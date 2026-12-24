# @mstar-factory/hub

The local Hub process: the HTTP and WebSocket server over one lease database, the Foreman
episode service over an injected external brain port, and the app release-lock shim.

## Commands

```
usage: hub factory create <name> [--charter <file>] [--state-dir <dir>] [--port <n>]
       hub cell create <factoryId> --repo <path> --charter <file> [--base-port <n> --port-count <n>] [--state-dir <dir>] [--port <n>]
       hub status [--port <n>]
       hub serve
       hub --help
```

- `hub serve` starts the listener on `MSTAR_HUB_PORT` (default `4270`, `0` for an OS-assigned
  port) under the host-supplied state directory, or the CLI's own `--state-dir` when run
  standalone.
- `hub factory create` and `hub cell create` call a running Hub to register a factory or land a
  cell; `hub status` reads the Hub's status.
- `MSTAR_OPERATOR_ID`, when present and valid, is the startup audit identity used for alarm
  acknowledgement; an invalid value refuses acknowledgement.

## External brain port

The Foreman episode service runs over `ExternalBrainPort` (`src/external-brain-port.ts`): an
adapter owns the host, its auth and the process group, while the Hub owns episodes, claims and
the Archive. The port contract is Node-free and carries discovery, probe, session open, streamed
turn frames, usage, cancel, close reclaim proof, and an optional `reclaim(pgid)` for restart
recovery of a process group a previous Hub launched.

`serveMain`/`startListener` accept the port through `ListenerSeams.port`; absent keeps
`/foreman/*` unavailable (`503 CONVERSATION_UNAVAILABLE`). `productionEpisodes` discovers one
target over the port and builds the episode service; a test may replace construction through
`ListenerSeams.createEpisodes`. Foreman episode events are published on the in-process HubBus as
`{ type: "foreman.episode", event }` and reach `/ws/hub/summary` and that factory's
`/ws/factories/:factoryId/stage` subscribers.

`ExternalBrainPort`, `ExternalBrainSession`, `ExternalBrainReclaimProof` and the refusal-code
list are re-exported from `src/index.ts`.

## Release lock shim

`src/release-lock.json` is the app-level version lock: the app version, the Node build and the
`dsh` release, each an exact version, plus the Node range. The document's shape:

```json
{ "appVersion": "<app>", "node": "<node build>", "dsh": "<dsh release>", "nodeRange": "^(>= alternatives)" }
```

- `src/release-lock.ts` parses it once and exports the frozen `APP_RELEASE_LOCK`. A missing,
  malformed, non-exact or unknown key fails closed as `RELEASE_LOCK_INVALID`.

## State directory and control metadata

One live Hub owns a state directory's control metadata through `hub.control.lock`, created
exclusively with the serving pid and a random owner token (`0600`). A second live Hub refuses
with `HUB_METADATA_BUSY`; a lock whose pid is gone is reclaimed only while the opened inode still
matches.

After the listener binds and the token is published, the Hub writes `hub.pid` and `hub.port`
under the host-supplied state directory, staged and renamed with mode `0600` (port first, so a
reader sees the previous file or the new one). A failed publication stops the start
(`HUB_METADATA_UNWRITABLE`). `stop()` removes both files only while they still name this server,
then removes the lock only while its token matches.

A state directory that is a symbolic link or not a real directory is refused with
`HUB_STATE_DIR_UNSAFE` before `mkdir`/`chmod`, the lease, the bind or any control-file write. A
state directory that cannot be created or written is refused with `HUB_STATE_DIR_UNWRITABLE`.
The desktop app's native coordinator reads the pid/port pair to decide whether an update may
restart the Hub.
