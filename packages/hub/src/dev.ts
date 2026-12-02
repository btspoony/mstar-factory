import { isEntryPoint } from "./cli.js";
import {
  installShutdown,
  portFromEnv,
  reason,
  startListener,
  type RunningHub,
} from "./serve.js";
import { ensureStateDir, resolveStateDir } from "./state-dir.js";

async function main(): Promise<void> {
  // A-28: one shared absolute directory, no default — every process must resolve the same one.
  const state = resolveStateDir(process.env.MSTAR_HUB_STATE_DIR);
  if (!state.ok) {
    console.error(`hub: ${state.code}: ${state.message}`);
    process.exit(1);
  }

  // Before the lease DB creates anything inside it: the directory is private first.
  try {
    ensureStateDir(state.dir);
  } catch (cause) {
    console.error(`hub: HUB_STATE_DIR_UNWRITABLE: ${reason(cause)}`);
    process.exit(1);
  }

  // Steps 6–8 live in serve.ts; `pnpm dev` skips the runtime checks (steps 3–5) entirely.
  let hub: RunningHub;
  try {
    hub = await startListener(state, portFromEnv(process.env.MSTAR_HUB_PORT));
  } catch (cause) {
    console.error(`hub: ${reason(cause)}`);
    process.exit(1);
  }

  installShutdown(hub.server, hub.db);
}

if (isEntryPoint(import.meta.url)) await main();
