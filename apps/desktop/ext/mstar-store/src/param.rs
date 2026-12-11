//! The rest-argument shape NSH 0.9.0 has no syntax for.
//!
//! `statement.get(...params)` / `.all(...params)` / `.run(...params)` pass a variable
//! number of positional values. NSH class members take a fixed list, and its optional
//! marker is a parameter whose type's last path segment is `Option`. This type is that
//! marker: it keeps "argument absent" (`undefined`) apart from a real `null` parameter,
//! so `get(a, null, c)` keeps its positions. The maximum arity here is 11, the measured
//! maximum in the seven store files at `40961e8`.

use nsh_core::JsonValue;
use nsh_core::element::{JsHost, JsIn, JsKind, JsOwned, JsValue, PropError, TsTypes};

/// One positional argument: absent, or a JSON value (null included).
#[derive(Clone, Debug, Default)]
pub enum Option {
    /// The caller passed no argument at this position.
    #[default]
    Missing,
    /// The caller passed `value` (which may be JSON `null`).
    Value(JsonValue),
}

impl Option {
    /// Adds this argument to `out`; `false` ends the positional list.
    pub fn push_into(self, out: &mut Vec<JsonValue>) -> bool {
        match self {
            Option::Missing => false,
            Option::Value(value) => {
                out.push(value);
                true
            }
        }
    }
}

impl JsValue for Option {
    fn ts_type(_: &mut TsTypes) -> String {
        "unknown".into()
    }

    fn from_js(value: JsIn<'_>) -> Result<Self, PropError> {
        match value.kind() {
            JsKind::Undefined => Ok(Option::Missing),
            _ => Ok(Option::Value(value.to_json()?)),
        }
    }

    fn to_js<'a>(&self, host: &'a dyn JsHost) -> Result<JsOwned<'a>, PropError> {
        match self {
            Option::Missing => Ok(JsOwned::new(host, host.undefined())),
            Option::Value(value) => value.to_js(host),
        }
    }
}
