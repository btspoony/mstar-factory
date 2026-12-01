use serde::Serialize;

/// The error a command rejects with. Tauri serializes it as `{ code, message }`
/// so the front end can switch on `code` (`isShellError` in `src/status.ts`).
#[derive(Debug, Serialize)]
pub struct ShellError {
    pub code: String,
    pub message: String,
}

impl ShellError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}
