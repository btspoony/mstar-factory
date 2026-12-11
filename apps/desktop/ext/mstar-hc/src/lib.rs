//! The desktop host's read-only `hc` port, an nshm of its own (`nsh.json`
//! `"dependencies"`): what `src/hc.ts` imports from `mstar-hc`.
//!
//! It runs the user's `<hcPath> connect` over JSON-RPC 2.0 on the child's
//! stdin/stdout, sends exactly `hello` and `terminal.list`, and answers JSON
//! text that `src/hc.ts` parses. Every failure is a named refusal beside fixed
//! copy — never an empty terminal list, and never a terminal mutation. The work
//! starts a process and waits on a child, so each call runs off the engine
//! thread.

use std::collections::BTreeMap;

use nsh_core::prelude::*;

pub mod protocol;

/// What the nshm exports to TSX, imported from `mstar-hc`.
#[native_module("mstar-hc")]
fn native(registry: &mut Registry) {
    registry.module::<Hc>();
}

/// The read-only `hc` capability.
#[module]
pub struct Hc;

#[module]
impl Hc {
    /// The core's version and method list: `{ status: "ok", version, methods }`,
    /// or a named refusal. Asserts the minimum version and that the core offers
    /// the read-only methods before answering.
    pub async fn version(hc_path: String) -> String {
        off_thread(move || protocol::version(&hc_path))
            .await
            .unwrap_or_else(protocol::failed)
    }

    /// The live terminals carrying every requested label:
    /// `{ status: "ok", terminals: [{ address, labels, state }] }`, or a named
    /// refusal. Runs the same version assertion first.
    pub async fn list(hc_path: String, labels: BTreeMap<String, String>) -> String {
        off_thread(move || protocol::list(&hc_path, &labels))
            .await
            .unwrap_or_else(protocol::failed)
    }
}

/// Runs one protocol call off the engine thread, with this crate's own fallback
/// when no engine runtime is present (as `updater-native` does).
async fn off_thread<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return tokio::task::spawn_blocking(work).await.ok();
    }
    fallback(work).await
}

/// The same off the caller's thread without an engine runtime: a thread of its
/// own, awaited through a oneshot, so the caller's future yields instead of
/// parking its thread on the channel.
async fn fallback<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (sender, receiver) = futures_channel::oneshot::channel();
    std::thread::Builder::new()
        .name("mstar-hc".into())
        .spawn(move || {
            let _ = sender.send(work());
        })
        .ok()?;
    receiver.await.ok()
}
