//! The application store's native half: a thin rusqlite binding, an nshm of its own in
//! `nsh.json` `"dependencies"` (`mstar-store`).
//!
//! It is the SQL layer only. Schema DDL and migrations stay in their TypeScript modules;
//! this crate owns no table, no migration, no transaction API, no statement cache and no
//! cursor. It exists so the seven store consumers keep their synchronous
//! `prepare(sql).get(...)` / `.all(...)` / `.run(...)` shape while the engine is the
//! bundled SQLite that `rusqlite` 0.44.0 ships.
//!
//! Every function is synchronous: a call holds the engine thread as `DatabaseSync` holds
//! Node's event loop. A failure is a thrown `Error` carrying `code`, `errcode` and
//! `errstr` as `node:sqlite` reports them, so `isBusy` (`errcode` 5 or 6) is unchanged.

use std::cell::RefCell;
use std::ffi::CStr;
use std::rc::Rc;
use std::time::Duration;

use nsh_core::JsonValue;
use nsh_core::prelude::*;
use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, Number};

mod param;

/// What the nshm exports to TSX, imported from `mstar-store`.
#[native_module("mstar-store")]
fn native(registry: &mut Registry) {
    registry.module::<Bindings>();
}

/// The module's functions: opening a file and the one blocking wait NSH lacks.
#[module]
pub struct Bindings;

/// Options accepted by [`Bindings::open`], the subset `node:sqlite`'s `DatabaseSync`
/// options the store calls: `readOnly` and `timeoutMs`.
#[derive(Debug, Default, Clone, Copy, JsObject)]
pub struct OpenOptions {
    read_only: Option<bool>,
    timeout_ms: Option<u64>,
}

#[module]
impl Bindings {
    /// Opens `path` and answers the store handle. A read-write open creates the file and
    /// installs no busy handler unless `timeoutMs` given; a read-only open neither creates
    /// nor writes. The path is a filesystem path, never a URI: `?`, `#` and `%` stay in the
    /// name, as `node:sqlite` treats them.
    pub fn open(path: String, options: Option<OpenOptions>) -> Result<Store, JsError> {
        Store::open_handle(&path, options.unwrap_or_default())
    }

    /// Blocks the calling thread for `ms` milliseconds: the replacement for the one
    /// `Atomics.wait` the store consumers use.
    pub fn sleep(ms: u64) {
        std::thread::sleep(Duration::from_millis(ms));
    }
}

/// One open SQLite file. Statements it prepares borrow the same connection; closing the
/// store closes it for every statement already handed out.
#[class]
pub struct Store {
    inner: Rc<Inner>,
}

struct Inner {
    connection: RefCell<Option<Connection>>,
}

impl Store {
    fn open_handle(path: &str, options: OpenOptions) -> Result<Self, JsError> {
        if let Some(ms) = options.timeout_ms
            && ms > i32::MAX as u64
        {
            return Err(JsError::Type(format!(
                "`timeoutMs` must not exceed {}",
                i32::MAX
            )));
        }
        // node:sqlite opens read-write with create and no busy handler; rusqlite's own
        // default is a 5000 ms handler, so the timeout is always written explicitly.
        // No `SQLITE_OPEN_URI`: the path is the file's name, so a data directory called
        // `a?b` or `a#b` is not parsed into a URI query or fragment.
        let flags = if options.read_only.unwrap_or(false) {
            OpenFlags::SQLITE_OPEN_READ_ONLY
        } else {
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE
        };
        let connection = Connection::open_with_flags(path, flags).map_err(js_error)?;
        connection
            .busy_timeout(Duration::from_millis(options.timeout_ms.unwrap_or(0)))
            .map_err(js_error)?;
        Ok(Store {
            inner: Rc::new(Inner {
                connection: RefCell::new(Some(connection)),
            }),
        })
    }

    fn with<T>(&self, run: impl FnOnce(&Connection) -> Result<T, JsError>) -> Result<T, JsError> {
        let guard = self.inner.connection.borrow();
        let connection = guard.as_ref().ok_or_else(closed_error)?;
        run(connection)
    }

    fn exec_sql(&self, sql: &str) -> Result<(), JsError> {
        self.with(|connection| connection.execute_batch(sql).map_err(js_error))
    }

    fn prepare_handle(&self, sql: &str) -> Statement {
        Statement {
            inner: Rc::clone(&self.inner),
            sql: sql.to_owned(),
        }
    }

    fn close_handle(&self) -> Result<(), JsError> {
        let connection = self.inner.connection.borrow_mut().take();
        match connection {
            None => Ok(()),
            Some(connection) => connection.close().map_err(|(_, cause)| js_error(cause)),
        }
    }

    fn in_transaction(&self) -> bool {
        let guard = self.inner.connection.borrow();
        guard
            .as_ref()
            .is_some_and(|connection| !connection.is_autocommit())
    }
}

#[class]
impl Store {
    /// Runs every statement in `sql`, stopping at the first failure; no row comes back.
    pub fn exec(&self, sql: String) -> Result<(), JsError> {
        self.exec_sql(&sql)
    }

    /// Holds `sql` for later calls; nothing is parsed or kept open here.
    pub fn prepare(&self, sql: String) -> Statement {
        self.prepare_handle(&sql)
    }

    /// Closes the connection. Closing an already closed store changes nothing.
    pub fn close(&self) -> Result<(), JsError> {
        self.close_handle()
    }

    /// True while a `BEGIN` is open on this connection.
    #[getter]
    pub fn is_transaction(&self) -> bool {
        self.in_transaction()
    }
}

/// One piece of SQL held between calls. Every call prepares it again, so no statement
/// outlives the call and no cursor is kept.
#[class]
pub struct Statement {
    inner: Rc<Inner>,
    sql: String,
}

impl Statement {
    fn with_connection<T>(
        &self,
        run: impl FnOnce(&Connection) -> Result<T, JsError>,
    ) -> Result<T, JsError> {
        let guard = self.inner.connection.borrow();
        let connection = guard.as_ref().ok_or_else(closed_error)?;
        run(connection)
    }

    fn query_one(&self, values: &[JsonValue]) -> Result<Row, JsError> {
        let params = bind(values)?;
        self.with_connection(|connection| {
            let mut statement = connection.prepare(&self.sql).map_err(js_error)?;
            let mut rows = statement
                .query(rusqlite::params_from_iter(params.iter()))
                .map_err(js_error)?;
            match rows.next().map_err(js_error)? {
                None => Ok(Row(None)),
                Some(row) => read_row(row).map(|row| Row(Some(row))).map_err(js_error),
            }
        })
    }

    fn query_all(&self, values: &[JsonValue]) -> Result<Vec<JsonValue>, JsError> {
        let params = bind(values)?;
        self.with_connection(|connection| {
            let mut statement = connection.prepare(&self.sql).map_err(js_error)?;
            let mut rows = statement
                .query(rusqlite::params_from_iter(params.iter()))
                .map_err(js_error)?;
            let mut out = Vec::new();
            while let Some(row) = rows.next().map_err(js_error)? {
                out.push(read_row(row).map_err(js_error)?);
            }
            Ok(out)
        })
    }

    fn execute(&self, values: &[JsonValue]) -> Result<u64, JsError> {
        let params = bind(values)?;
        self.with_connection(|connection| {
            connection
                .execute(&self.sql, rusqlite::params_from_iter(params.iter()))
                .map(|changes| changes as u64)
                .map_err(js_error)
        })
    }
}

#[class]
impl Statement {
    /// The first row, or `undefined` when the statement answers none.
    pub fn get(
        &self,
        p0: param::Option,
        p1: param::Option,
        p2: param::Option,
        p3: param::Option,
        p4: param::Option,
        p5: param::Option,
        p6: param::Option,
        p7: param::Option,
        p8: param::Option,
        p9: param::Option,
        p10: param::Option,
    ) -> Result<Row, JsError> {
        self.query_one(&collect([p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10]))
    }

    /// Every row the statement answers, in its own order.
    pub fn all(
        &self,
        p0: param::Option,
        p1: param::Option,
        p2: param::Option,
        p3: param::Option,
        p4: param::Option,
        p5: param::Option,
        p6: param::Option,
        p7: param::Option,
        p8: param::Option,
        p9: param::Option,
        p10: param::Option,
    ) -> Result<Vec<JsonValue>, JsError> {
        self.query_all(&collect([p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10]))
    }

    /// Runs the statement; answers `{ changes }` — the only field any caller reads.
    pub fn run(
        &self,
        p0: param::Option,
        p1: param::Option,
        p2: param::Option,
        p3: param::Option,
        p4: param::Option,
        p5: param::Option,
        p6: param::Option,
        p7: param::Option,
        p8: param::Option,
        p9: param::Option,
        p10: param::Option,
    ) -> Result<RunResult, JsError> {
        self.execute(&collect([p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10]))
            .map(|changes| RunResult { changes })
    }
}

/// The result of a write statement.
#[derive(Debug, Clone, Copy, PartialEq, Eq, JsObject)]
pub struct RunResult {
    changes: u64,
}

/// A row object, or `undefined` when a `get` matched none. `null` would be wrong: the
/// callers test `result !== undefined`.
pub struct Row(std::option::Option<JsonValue>);

impl JsValue for Row {
    fn ts_type(_: &mut nsh_core::element::TsTypes) -> String {
        "Record<string, unknown> | undefined".into()
    }

    fn from_js(value: nsh_core::element::JsIn<'_>) -> Result<Self, nsh_core::element::PropError> {
        JsonValue::from_js(value).map(|value| Row(Some(value)))
    }

    fn to_js<'a>(
        &self,
        host: &'a dyn nsh_core::element::JsHost,
    ) -> Result<nsh_core::element::JsOwned<'a>, nsh_core::element::PropError> {
        match &self.0 {
            Some(row) => row.to_js(host),
            None => Ok(nsh_core::element::JsOwned::new(host, host.undefined())),
        }
    }
}

/// One missing call argument stops the list; a `null` argument is kept in place.
fn collect(values: [param::Option; 11]) -> Vec<JsonValue> {
    let mut out = Vec::with_capacity(values.len());
    for value in values {
        if !value.push_into(&mut out) {
            break;
        }
    }
    out
}

/// A parameter is `null`, a number or a string, as §3.1 states. An integral number binds
/// as `INTEGER` (what a JavaScript millisecond timestamp means to every column here) and
/// a fractional one as `REAL`.
fn bind(values: &[JsonValue]) -> Result<Vec<SqlValue>, JsError> {
    values
        .iter()
        .map(|value| match value {
            JsonValue::Null => Ok(SqlValue::Null),
            JsonValue::Number(number) => match number.as_i64() {
                Some(integer) => Ok(SqlValue::Integer(integer)),
                None => number
                    .as_f64()
                    .filter(|real| real.is_finite())
                    .map(SqlValue::Real)
                    .ok_or_else(|| unsupported(value)),
            },
            JsonValue::String(text) => Ok(SqlValue::Text(text.clone())),
            other => Err(unsupported(other)),
        })
        .collect()
}

fn unsupported(value: &JsonValue) -> JsError {
    JsError::Type(format!(
        "unsupported SQL parameter type: {}",
        match value {
            JsonValue::Bool(_) => "boolean",
            JsonValue::Array(_) => "array",
            JsonValue::Object(_) => "object",
            _ => "value",
        }
    ))
}

fn read_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<JsonValue> {
    let count = row.as_ref().column_count();
    let mut fields = Map::with_capacity(count);
    for index in 0..count {
        let name = row.as_ref().column_name(index)?.to_owned();
        let value = match row.get_ref(index)? {
            ValueRef::Null => JsonValue::Null,
            ValueRef::Integer(integer) => JsonValue::Number(Number::from(integer)),
            ValueRef::Real(real) => Number::from_f64(real)
                .map(JsonValue::Number)
                .unwrap_or(JsonValue::Null),
            ValueRef::Text(bytes) => JsonValue::String(String::from_utf8_lossy(bytes).into_owned()),
            // No store column is a BLOB (measured); refuse one instead of guessing a shape.
            ValueRef::Blob(_) => {
                return Err(rusqlite::Error::InvalidColumnType(
                    index,
                    name,
                    rusqlite::types::Type::Blob,
                ));
            }
        };
        fields.insert(name, value);
    }
    Ok(JsonValue::Object(fields))
}

fn closed_error() -> JsError {
    JsError::Error("database is closed".into())
}

/// Maps a rusqlite failure to the `node:sqlite` error shape: `code`
/// `ERR_SQLITE_ERROR`, `errcode` the extended result code (what Node reports: 1555 for a
/// duplicate primary key, 2067 for a unique column, 5 for a lock) and `errstr` SQLite's
/// text for it. Other rusqlite failures keep their message.
fn js_error(error: rusqlite::Error) -> JsError {
    let text = error.to_string();
    match error {
        rusqlite::Error::SqliteFailure(failure, message) => {
            sqlite_failure(failure, message.unwrap_or(text))
        }
        rusqlite::Error::SqlInputError {
            error: failure,
            msg,
            ..
        } => sqlite_failure(failure, msg),
        other => JsError::Error(other.to_string()),
    }
}

fn sqlite_failure(failure: rusqlite::ffi::Error, message: String) -> JsError {
    let errcode = failure.extended_code.get();
    let errstr = unsafe {
        CStr::from_ptr(rusqlite::ffi::sqlite3_errstr(errcode))
            .to_string_lossy()
            .into_owned()
    };
    JsError::Error(message)
        .with_code("ERR_SQLITE_ERROR")
        .with("errcode", errcode)
        .with("errstr", errstr)
}

#[cfg(test)]
mod tests;
