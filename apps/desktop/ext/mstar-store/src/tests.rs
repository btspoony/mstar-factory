use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use nsh_core::JsonValue;
use serde_json::json;

use super::*;

static NEXT: AtomicU64 = AtomicU64::new(0);

struct Temp { path: PathBuf }

impl Temp {
    fn new() -> Temp {
        let path = std::env::temp_dir().join(format!("mstar-store-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&path).unwrap();
        Temp { path }
    }

    fn file(&self, name: &str) -> PathBuf { self.path.join(name) }

    fn text(path: &Path) -> &str { path.to_str().unwrap() }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn open_rw(path: &Path) -> Store {
    Store::open_handle(Temp::text(path), OpenOptions::default()).unwrap()
}

fn open_at(path: &Path, options: OpenOptions) -> Result<Store, JsError> {
    Store::open_handle(Temp::text(path), options)
}

fn open_ro(path: &Path) -> Store {
    open_at(path, OpenOptions { read_only: Some(true), timeout_ms: Some(5_000) }).unwrap()
}

fn run_in(path: &Path, sql: &str) {
    open_rw(path).exec_sql(sql).unwrap();
}

fn args(values: &[JsonValue]) -> [param::Option; 11] {
    let mut out: [param::Option; 11] = std::array::from_fn(|_| param::Option::Missing);
    for (slot, value) in out.iter_mut().zip(values) {
        *slot = param::Option::Value(value.clone());
    }
    out
}

fn errcode(error: &JsError) -> i64 {
    let JsError::Fields(fields) = error else { panic!("expected a SqliteFailure-shaped error, got {error:?}"); };
    fields.field("errcode").and_then(JsonValue::as_i64).expect("errcode")
}

fn errstr(error: &JsError) -> &str {
    let JsError::Fields(fields) = error else { panic!("expected a SqliteFailure-shaped error, got {error:?}"); };
    fields.field("errstr").and_then(JsonValue::as_str).expect("errstr")
}

fn row(row: Row) -> JsonValue { row.0.expect("one row") }

fn get_one(store: &Store, sql: &str, values: &[JsonValue]) -> JsonValue {
    row(store.prepare_handle(sql).query_one(values).unwrap())
}

fn bridge_run(statement: &Statement, values: &[JsonValue]) -> Result<RunResult, JsError> {
    let [p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10] = args(values);
    statement.run(p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10)
}

fn bridge_get(statement: &Statement, values: &[JsonValue]) -> Result<Row, JsError> {
    let [p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10] = args(values);
    statement.get(p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10)
}

fn bridge_all(statement: &Statement, values: &[JsonValue]) -> Result<Vec<JsonValue>, JsError> {
    let [p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10] = args(values);
    statement.all(p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10)
}

#[test]
fn transactions_commit_rollback_and_track_state() {
    let temp = Temp::new();
    let path = temp.file("state.sqlite");
    {
        let store = open_rw(&path);
        store.exec_sql("CREATE TABLE rows (id INTEGER PRIMARY KEY, label TEXT NOT NULL)").unwrap();
        assert!(!store.in_transaction());
        store.exec_sql("BEGIN IMMEDIATE").unwrap();
        assert!(store.in_transaction());
        store.prepare_handle("INSERT INTO rows (id, label) VALUES (?, ?)").execute(&[json!(1), json!("kept")]).unwrap();
        store.exec_sql("COMMIT").unwrap();
        assert!(!store.in_transaction());
        store.close_handle().unwrap();
    }
    let store = open_rw(&path);
    assert_eq!(get_one(&store, "SELECT COUNT(*) AS n FROM rows", &[])["n"], json!(1));

    // A constraint failure leaves the transaction open; the caller rolls back or commits.
    store.exec_sql("BEGIN IMMEDIATE").unwrap();
    store.prepare_handle("INSERT INTO rows (id, label) VALUES (?, ?)").execute(&[json!(2), json!("second")]).unwrap();
    assert!(store.prepare_handle("INSERT INTO rows (id, label) VALUES (?, ?)").execute(&[json!(2), json!("duplicate")]).is_err());
    assert!(store.in_transaction());
    store.exec_sql("COMMIT").unwrap();
    assert!(!store.in_transaction());
    assert_eq!(get_one(&store, "SELECT COUNT(*) AS n FROM rows", &[])["n"], json!(2));

    store.exec_sql("BEGIN IMMEDIATE").unwrap();
    store.prepare_handle("INSERT INTO rows (id, label) VALUES (?, ?)").execute(&[json!(3), json!("rolled")]).unwrap();
    store.exec_sql("ROLLBACK").unwrap();
    assert!(!store.in_transaction());
    assert_eq!(get_one(&store, "SELECT COUNT(*) AS n FROM rows", &[])["n"], json!(2));
    assert!(store.prepare_handle("SELECT id FROM rows WHERE id = ?").query_one(&[json!(3)]).unwrap().0.is_none());
}

#[test]
fn wal_and_busy_timeout_round_trip_through_exec() {
    let temp = Temp::new();
    let store = open_rw(&temp.file("state.sqlite"));
    store.exec_sql("PRAGMA journal_mode = WAL").unwrap();
    store.exec_sql("PRAGMA busy_timeout = 5000").unwrap();
    assert_eq!(get_one(&store, "PRAGMA journal_mode", &[])["journal_mode"], json!("wal"));
    assert_eq!(get_one(&store, "PRAGMA busy_timeout", &[])["timeout"], json!(5000));
}

#[test]
fn get_all_and_run_carry_null_integral_real_and_string_values() {
    let temp = Temp::new();
    let store = open_rw(&temp.file("state.sqlite"));
    store.exec_sql("CREATE TABLE rows (id INTEGER PRIMARY KEY, label TEXT NOT NULL, ratio REAL NOT NULL, note TEXT)").unwrap();

    let insert = store.prepare_handle("INSERT INTO rows (id, label, ratio, note) VALUES (?, ?, ?, ?)");
    let changes = insert.execute(&[json!(1), json!("alpha"), json!(1.5), JsonValue::Null]).unwrap();
    assert_eq!(changes, 1);
    insert.execute(&[json!(2), json!("beta"), json!(2.25), json!("set")]).unwrap();

    let one = get_one(&store, "SELECT id, label, ratio, note FROM rows WHERE id = ?", &[json!(1)]);
    assert!(one["id"].is_i64());
    assert_eq!(one["label"], json!("alpha"));
    assert!(one["ratio"].is_f64());
    assert_eq!(one["note"], JsonValue::Null);

    let all = store.prepare_handle("SELECT id, label FROM rows ORDER BY id").query_all(&[]).unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(all[1]["label"], json!("beta"));
}

#[test]
fn get_asks_for_undefined_when_no_row_matches() {
    let temp = Temp::new();
    let store = open_rw(&temp.file("state.sqlite"));
    store.exec_sql("CREATE TABLE rows (id INTEGER PRIMARY KEY)").unwrap();
    let statement = store.prepare_handle("SELECT id FROM rows WHERE id = ?");
    assert!(statement.query_one(&[json!(99)]).unwrap().0.is_none());
    // Through the bridge member, with the positional list a TS caller passes.
    assert!(bridge_get(&statement, &[json!(99)]).unwrap().0.is_none());
}

#[test]
fn bridge_members_keep_null_positions_in_the_middle() {
    let temp = Temp::new();
    let store = open_rw(&temp.file("state.sqlite"));
    store.exec_sql("CREATE TABLE rows (a TEXT, b TEXT, c TEXT)").unwrap();
    let insert = store.prepare_handle("INSERT INTO rows (a, b, c) VALUES (?, ?, ?)");
    let result = bridge_run(&insert, &[json!("left"), JsonValue::Null, json!("right")]).unwrap();
    assert_eq!(result.changes, 1);

    let select = store.prepare_handle("SELECT a, b, c FROM rows");
    let row = row(bridge_get(&select, &[]).unwrap());
    assert_eq!(row["a"], json!("left"));
    assert_eq!(row["b"], JsonValue::Null);
    assert_eq!(row["c"], json!("right"));
    assert_eq!(bridge_all(&select, &[]).unwrap().len(), 1);
}

#[test]
fn busy_writes_report_busy_and_busy_timeout_controls_the_wait() {
    let temp = Temp::new();
    let path = temp.file("state.sqlite");
    let writer = open_rw(&path);
    writer.exec_sql("CREATE TABLE rows (id INTEGER PRIMARY KEY, label TEXT NOT NULL); INSERT INTO rows (id, label) VALUES (1, 'held')").unwrap();
    writer.exec_sql("BEGIN IMMEDIATE").unwrap();

    let reader = open_rw(&path);
    let insert = reader.prepare_handle("INSERT INTO rows (id, label) VALUES (?, ?)");
    // No busy handler: the refused write answers at once with SQLITE_BUSY/LOCKED.
    let started = Instant::now();
    let error = insert.execute(&[json!(2), json!("blocked")]).unwrap_err();
    assert!(matches!(errcode(&error), 5 | 6), "unexpected errcode: {error:?}");
    assert!(started.elapsed() < Duration::from_secs(2));

    reader.exec_sql("PRAGMA busy_timeout = 250").unwrap();
    let started = Instant::now();
    let error = insert.execute(&[json!(2), json!("waited")]).unwrap_err();
    assert!(matches!(errcode(&error), 5 | 6), "unexpected errcode: {error:?}");
    assert!(started.elapsed() >= Duration::from_millis(200), "the write did not wait: {:?}", started.elapsed());

    reader.exec_sql("PRAGMA busy_timeout = 0").unwrap();
    let started = Instant::now();
    let error = insert.execute(&[json!(3), json!("immediate")]).unwrap_err();
    assert!(matches!(errcode(&error), 5 | 6), "unexpected errcode: {error:?}");
    assert!(started.elapsed() < Duration::from_millis(200), "the wait was not restored to none: {:?}", started.elapsed());
    writer.exec_sql("ROLLBACK").unwrap();
}

#[test]
fn read_only_open_reads_and_refuses_a_write() {
    let temp = Temp::new();
    let path = temp.file("state.sqlite");
    run_in(&path, "CREATE TABLE rows (id INTEGER PRIMARY KEY, label TEXT NOT NULL); INSERT INTO rows (id, label) VALUES (1, 'kept')");
    let reader = open_ro(&path);
    assert_eq!(get_one(&reader, "SELECT label FROM rows WHERE id = ?", &[json!(1)])["label"], json!("kept"));
    let error = reader.exec_sql("INSERT INTO rows (id, label) VALUES (2, 'nope')");
    assert_eq!(errcode(&error.unwrap_err()), 8);
}

#[test]
fn ordinary_open_treats_uri_significant_paths_literally() {
    let temp = Temp::new();
    let path = temp.file("state?mode=ro#frag%2e.sqlite");
    run_in(&path, "CREATE TABLE rows (id INTEGER PRIMARY KEY); INSERT INTO rows (id) VALUES (7)");
    // The whole name is the file: no URI query, fragment or escape was cut off it.
    assert!(path.exists(), "the literal path holds the database");
    assert!(!temp.file("state").exists(), "a URI-parsed prefix must not become the file");
    let reader = open_ro(&path);
    assert_eq!(get_one(&reader, "SELECT id FROM rows", &[])["id"], json!(7));
}

#[test]
fn read_only_attach_resolves_a_file_uri_and_refuses_a_write_to_its_source() {
    let temp = Temp::new();
    let source = temp.file("source.sqlite");
    run_in(&source, "CREATE TABLE rows (id INTEGER PRIMARY KEY); INSERT INTO rows (id) VALUES (1)");
    let target = open_rw(&temp.file("target.sqlite"));
    target.exec_sql(&format!("ATTACH DATABASE 'file:{}?mode=ro' AS source", source.display())).unwrap();
    assert_eq!(get_one(&target, "SELECT COUNT(*) AS n FROM source.rows", &[])["n"], json!(1));
    let error = target.exec_sql("INSERT INTO source.rows (id) VALUES (2)");
    assert_eq!(errcode(&error.unwrap_err()), 8);
}

#[test]
fn sleep_blocks_the_calling_thread() {
    let started = Instant::now();
    Bindings::sleep(20);
    assert!(started.elapsed() >= Duration::from_millis(20));
}

#[test]
fn malformed_sql_reports_the_sqlite_message() {
    let temp = Temp::new();
    let store = open_rw(&temp.file("state.sqlite"));
    let error = store.exec_sql("SELEKT 1").unwrap_err();
    assert_eq!(errcode(&error), 1);
    assert!(error.message().contains("syntax error"), "unexpected message: {}", error.message());

    // A malformed statement creates nothing.
    store.exec_sql("CREATE TABLE kept (id INTEGER)").unwrap();
    let _ = store.exec_sql("CREATE TABLE broken (id INTEGER) STRICT NOK");
    let tables = store.prepare_handle("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").query_all(&[]).unwrap();
    assert_eq!(tables, vec![json!({ "name": "kept" })]);
}

#[test]
fn a_missing_directory_reports_an_open_failure_and_creates_nothing() {
    let temp = Temp::new();
    let missing_dir = temp.file("absent");
    let path = missing_dir.join("state.sqlite");
    let Err(error) = open_at(&path, OpenOptions::default()) else { panic!("a missing directory opened"); };
    assert_eq!(errcode(&error), 14);
    assert!(!missing_dir.exists());
}

#[test]
fn a_corrupt_file_reports_not_a_database() {
    let temp = Temp::new();
    let path = temp.file("state.sqlite");
    std::fs::write(&path, b"this is not a sqlite database").unwrap();
    let store = open_at(&path, OpenOptions::default()).unwrap();
    let error = store.exec_sql("PRAGMA journal_mode = WAL").unwrap_err();
    assert!(error.message().contains("not a database"), "unexpected message: {}", error.message());
    // The refused open leaves the bytes it found alone.
    assert_eq!(std::fs::read(&path).unwrap(), b"this is not a sqlite database");
}

#[test]
fn close_is_idempotent_and_later_calls_refuse() {
    let temp = Temp::new();
    let store = open_rw(&temp.file("state.sqlite"));
    store.close_handle().unwrap();
    store.close_handle().unwrap();
    let error = store.exec_sql("SELECT 1").unwrap_err();
    assert_eq!(error.message(), "database is closed");
}

#[test]
fn constraint_failures_report_the_errcodes_node_sqlite_reports() {
    let temp = Temp::new();
    let store = open_rw(&temp.file("state.sqlite"));
    store.exec_sql("CREATE TABLE rows (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE); INSERT INTO rows (id, key) VALUES (1, 'one')").unwrap();

    // Measured on live node:sqlite 26.13.1: a duplicate primary key is 1555, a duplicate
    // unique column 2067, and both carry errstr "constraint failed".
    let primary = store.prepare_handle("INSERT INTO rows (id, key) VALUES (?, ?)").execute(&[json!(1), json!("other")]).unwrap_err();
    assert_eq!(errcode(&primary), 1555);
    assert_eq!(errstr(&primary), "constraint failed");
    let unique = store.prepare_handle("INSERT INTO rows (id, key) VALUES (?, ?)").execute(&[json!(2), json!("one")]).unwrap_err();
    assert_eq!(errcode(&unique), 2067);
    assert_eq!(errstr(&unique), "constraint failed");
}
