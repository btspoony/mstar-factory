//! Pure forwarding Native Shell module shim for the pinned `mindcore-nshm` GitHub crate.
//!
//! Exists solely because `nsh 0.10.1` cannot resolve a Cargo workspace member directly from
//! a GitHub source URL. Carries zero extra logic, filesystem access, or exported APIs.

use nsh_core::element::{Registry, native_module};

/// Re-exports `mindcore-nshm`'s single `"mindcore"` module unchanged.
#[native_module("mindcore")]
fn native(registry: &mut Registry) {
    registry
        .class::<mindcore_nshm::MindcoreClient>()
        .class::<mindcore_nshm::MindHandle>();
}
