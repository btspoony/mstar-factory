//! The closed error-code vocabulary of `factory-exec`.
//!
//! Every refusal is one of twenty constant codes. A failure result carries nothing else:
//! no host path, PID, stderr, credential or free-form message is ever serialized.

use serde_json::{json, Value};

/// The closed set of failure codes a TSX caller switches on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Code {
    InvalidInput,
    RepoNotAttached,
    RepoInvalid,
    GitignoreMissingMstar,
    PathOutsideAnchor,
    WorktreeNotOwned,
    WorktreeExists,
    WorktreeRemoveFailed,
    HcNotInstalled,
    HcVersionUnsupported,
    HcUnavailable,
    LabelInvalid,
    LabelMismatch,
    WorkerProfileUnsupported,
    WorkerNotFound,
    IoFailed,
    OutputTruncated,
    Timeout,
    HerdrNotInstalled,
    HerdrUnavailable,
}

impl Code {
    /// Every code, in contract order.
    #[cfg(test)]
    pub const ALL: [Code; 20] = [
        Code::InvalidInput,
        Code::RepoNotAttached,
        Code::RepoInvalid,
        Code::GitignoreMissingMstar,
        Code::PathOutsideAnchor,
        Code::WorktreeNotOwned,
        Code::WorktreeExists,
        Code::WorktreeRemoveFailed,
        Code::HcNotInstalled,
        Code::HcVersionUnsupported,
        Code::HcUnavailable,
        Code::LabelInvalid,
        Code::LabelMismatch,
        Code::WorkerProfileUnsupported,
        Code::WorkerNotFound,
        Code::IoFailed,
        Code::OutputTruncated,
        Code::Timeout,
        Code::HerdrNotInstalled,
        Code::HerdrUnavailable,
    ];

    /// The wire spelling of this code.
    pub fn as_str(self) -> &'static str {
        match self {
            Code::InvalidInput => "INVALID_INPUT",
            Code::RepoNotAttached => "REPO_NOT_ATTACHED",
            Code::RepoInvalid => "REPO_INVALID",
            Code::GitignoreMissingMstar => "GITIGNORE_MISSING_MSTAR",
            Code::PathOutsideAnchor => "PATH_OUTSIDE_ANCHOR",
            Code::WorktreeNotOwned => "WORKTREE_NOT_OWNED",
            Code::WorktreeExists => "WORKTREE_EXISTS",
            Code::WorktreeRemoveFailed => "WORKTREE_REMOVE_FAILED",
            Code::HcNotInstalled => "HC_NOT_INSTALLED",
            Code::HcVersionUnsupported => "HC_VERSION_UNSUPPORTED",
            Code::HcUnavailable => "HC_UNAVAILABLE",
            Code::LabelInvalid => "LABEL_INVALID",
            Code::LabelMismatch => "LABEL_MISMATCH",
            Code::WorkerProfileUnsupported => "WORKER_PROFILE_UNSUPPORTED",
            Code::WorkerNotFound => "WORKER_NOT_FOUND",
            Code::IoFailed => "IO_FAILED",
            Code::OutputTruncated => "OUTPUT_TRUNCATED",
            Code::Timeout => "TIMEOUT",
            Code::HerdrNotInstalled => "HERDR_NOT_INSTALLED",
            Code::HerdrUnavailable => "HERDR_UNAVAILABLE",
        }
    }
}

/// One operation's answer before it becomes JSON text.
pub type Outcome = Result<Value, Code>;

/// The success envelope: `{ "ok": true, "value": ... }`.
pub fn ok(value: Value) -> String {
    json!({ "ok": true, "value": value }).to_string()
}

/// The failure envelope: `{ "ok": false, "code": "..." }` and nothing else.
pub fn fail(code: Code) -> String {
    json!({ "ok": false, "code": code.as_str() }).to_string()
}

/// Renders an [`Outcome`] as the JSON text every exported method answers with.
pub fn render(outcome: Outcome) -> String {
    match outcome {
        Ok(value) => ok(value),
        Err(code) => fail(code),
    }
}
