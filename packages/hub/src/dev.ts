import { isEntryPoint } from "./cli.js";
import { serveMain } from "./serve.js";

async function main(): Promise<void> {
  // `pnpm dev` runs the same sequence as `hub serve`, without the managed-home runtime steps. It is
  // a standalone CLI boundary, so it resolves its own environment and passes explicit paths.
  const stateDir = process.env.MSTAR_HUB_STATE_DIR;
  const lockDir = process.env.MSTAR_LOCK_DIR;
  process.exitCode = await serveMain({
    assertRuntime: false,
    ...(stateDir === undefined ? {} : { stateDir }),
    ...(lockDir === undefined ? {} : { lockDir }),
  });
}

if (isEntryPoint(import.meta.url)) await main();
