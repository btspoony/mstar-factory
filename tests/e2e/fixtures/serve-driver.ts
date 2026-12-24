/**
 * `hub serve` for the spawned startup tests: the real startup sequence with only the state
 * directory and port taken from the environment, exactly as the CLI boundary passes them.
 */
import { serveMain } from "../../../packages/hub/src/serve.ts";

if (process.argv[2] === "serve") {
  const stateDir = process.env.MSTAR_HUB_STATE_DIR;
  process.exitCode = await serveMain(stateDir === undefined ? {} : { stateDir });
} else {
  process.stderr.write("usage: serve-driver.ts serve\n");
  process.exitCode = 2;
}
