# ADR: Use agents-hub as the external brain runtime inside single-process NSH

Status: implemented — agents-hub-nshm hosts the resident assistant and Foreman episodes with external Harness sessions and zero credential custody

Date: 2026-12-24
Supersedes: `archived/architecture/2026-12-03-managed-dsh-runtime-supervision.md`, `archived/process/2026-12-01-dsh-version-pin-and-composition-assert.md`, `rejected/architecture/2026-12-01-foreman-dsh-embedding-channel.md`, `rejected/architecture/2026-12-01-onboarding-foreman-account-sign-in.md`, `rejected/architecture/2026-12-01-foreman-tool-carrier.md`
Related: [v0.3 Attention Hub and multi-process Mindcore](2026-12-25-v03-attention-hub-and-multiprocess-mindcore.md) — single resident Hub chief assistant, terminology rules, `ExternalBrainReclaimProof` alignment, and 5-point FS boundary record for `mindcore-nshm`

## Problem



## Decision

The desktop adopts the single-process Native Shell Hub and replaces the retired dsh-bound runtime with `agents-hub-nshm`. Exact dependency versions belong to `apps/desktop/nsh.json`, `apps/desktop/nsh.lock` and upstream manifests. The pure-domain Hub core runs in-process over `mstar-store`; the standalone Node Hub, owned Node bootstrap, HTTP/WS gateway, DSH compatibility layer, `runtime-probe`, `factory-mcp` and `factory-carrier-plugin` stay deleted.

Factory adds no setup friction to a selected external Harness: no Cordis patch, no stripped built-in tools and no injected host plugin. Deterministic authority lives at Factory's sinks — the single-writer ledger, external merge gates, `hc` worker isolation and reclamation proofs — rather than in a Harness tool list.

`agents-hub` drives the resident `hub_chief` assistant and bounded Foreman episodes. Session teardown returns `ReclaimProofView`, mapped to `ExternalBrainReclaimProof`; `gone` and `zombies_only` normalize to `gone`. Discovery uses built-in pure-Rust `PathEnrichment` for standard package-manager directories without a login-shell prerequisite. Optional `extraDirs`, `loginShell` and binding-inspection additions remain extension points for non-standard installations.

Escalation uses the retained pure-domain `ESCALATE_ALARM`/`escalateToHuman` ledger in `packages/node` through Factory-controlled entry points. No MCP server or readiness receipt is required. Workers remain exclusively in `hc`; `agents-hub` is never a worker scheduler or business-state writer.

The desktop links `agents-hub-nshm`, `factory-exec` and `mindcore-nshm` alongside `mstar-store` and `updater-native`. JavaScript `process` and `network` remain ungranted, filesystem access remains `${dataDir}`, and the package contains no Node, dsh or `hc` runtime.

## Alternatives considered



## Consequences

The thin multi-driver boundary replaces the former dsh/Node compatibility surface while preserving Archive, Episode, alarm and escalation semantics. External Harnesses retain their own installation, credentials and built-in tools.

Removing `factory-mcp` removes a guaranteed in-turn escalation tool. Factory-controlled events and commands preserve durable escalation, but a future model-callable multi-tool carrier needs its own ADR.

External Harness versions and non-standard install locations can change independently. Binding probes, discovery extensions and reclamation proofs detect failures without borrowing credentials or widening permissions. Packaged LaunchServices discovery and live-provider behavior remain external verification boundaries.
