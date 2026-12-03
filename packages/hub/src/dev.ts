import { isEntryPoint } from "./cli.js";
import { serveMain } from "./serve.js";

async function main(): Promise<void> {
  // `pnpm dev` runs the same sequence as `hub serve`, without the managed-home runtime steps.
  process.exitCode = await serveMain({ assertRuntime: false });
}

if (isEntryPoint(import.meta.url)) await main();
