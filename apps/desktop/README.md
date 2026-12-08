# apps/desktop

The Morning Star Factory desktop host (`@mstar-factory/desktop`), an [NSH](https://nsh.dev)
TSX app: one accessory console window, a tray with Open Console and Quit, a global
shortcut and start-at-login, with explicit quit mode so closing the console only hides it.

`nsh.json` declares macOS 14, the accessory activation policy and the `application`
capability plus normal/overlay windows. It grants no network, filesystem or process
capability. The overlay kind is declared for later use; this host mounts no overlay.

`src/readiness.ts` is the deterministic readiness report: the host is ready and every
runtime slice the native-shell migration has not carried over is listed with its issue.
`src/shortcut.ts` holds the shortcut's real registration state (`pending`, `registered`,
`unavailable`). Neither reports Hub connectivity or a service that does not exist.

## Commands

Run from this directory; install the latest stable NSH first
(`curl -fsSL https://nsh.dev/install.sh | sh`, then `nsh -V`).

| Command | What it does |
|---------|--------------|
| `pnpm dev` | `nsh dev`: the app with hot reload |
| `pnpm typecheck` | `nsh check`; also generates the ignored `.nsh/` declarations |
| `pnpm test` | `nsh test`: headless tests for readiness, shortcut state and app lifecycle |
| `pnpm design:check` | checks the tracked design fixture and its parity with `DESIGN.md` |
| `nsh test App.test.tsx --target macos` | the lifecycle tests on the macOS development host |

The rendered console is still minimal; the readiness hull and design contract are
Task 6 of the native-shell migration. The remaining runtime services, updater, pet,
sign-in and Node/dsh/hc installation are owned by their listed issues.
