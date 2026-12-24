import { isEntryPoint } from "./cli.js";
import { serveMain } from "./serve.js";

async function main(): Promise<void> {
  // `pnpm dev` runs the same sequence as `hub serve`. It is a standalone CLI boundary, so it
  // resolves its own environment and passes explicit paths.
  const stateDir = process.env.MSTAR_HUB_STATE_DIR;
  process.exitCode = await serveMain(stateDir === undefined ? {} : { stateDir });
}

if (isEntryPoint(import.meta.url)) await main();
