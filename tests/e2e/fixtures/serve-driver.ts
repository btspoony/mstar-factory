/**
 * `hub serve` for the spawned startup tests: the real startup sequence with only the Node install
 * replaced by the interpreter that already runs this process. The spawned case still walks the
 * state/home resolution, the dsh install, the real guard and the listener, without downloading Node
 * or creating `state/runtime`; the owned installer itself is proven by `owned-runtime.e2e.ts`.
 */
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  NODE_RUNTIME_PIN,
  resolveNodeTarget,
  type NodeRuntimeIdentity,
  type NodeRuntimeOptions,
  type NodeRuntimeResult,
} from "../../../packages/hub/src/node-runtime.ts";
import { serveMain } from "../../../packages/hub/src/serve.ts";

/** The identity this driver already runs under: verified for the test, not installed by it. */
function injectedRuntime(options: NodeRuntimeOptions): NodeRuntimeResult {
  // The real installer creates the state directory under its lease before any dsh work, so a case
  // that expects `state/` to exist (empty, or with a token) still observes production's shape.
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
  const target = resolveNodeTarget(process.platform, process.arch);
  if (target === undefined) throw new Error(`no committed Node target for ${process.platform}-${process.arch}`);
  const runtime: NodeRuntimeIdentity = {
    version: NODE_RUNTIME_PIN.version,
    target,
    platform: process.platform,
    arch: process.arch,
    root: dirname(dirname(process.execPath)),
    executable: process.execPath,
    archiveSha256: NODE_RUNTIME_PIN.archives[target],
  };
  return { ok: true, status: "satisfied", runtime };
}

if (process.argv[2] === "serve") {
  // This driver is the test's CLI boundary: it resolves the environment once and passes explicit
  // paths, exactly as `hub serve` does.
  const stateDir = process.env.MSTAR_HUB_STATE_DIR;
  const dshHome = process.env.MSTAR_DSH_HOME;
  const lockDir =
    process.env.MSTAR_LOCK_DIR ??
    (stateDir === undefined || !isAbsolute(stateDir) ? undefined : join(dirname(resolve(stateDir)), "locks"));
  const validationHomeRoot = process.env.MSTAR_TEST_VALIDATION_HOME_ROOT;
  process.exitCode = await serveMain({
    assertRuntime: true,
    installNode: async (options) => injectedRuntime(options),
    ...(stateDir === undefined ? {} : { stateDir }),
    ...(dshHome === undefined ? {} : { dshHome }),
    ...(lockDir === undefined ? {} : { lockDir }),
    ...(validationHomeRoot === undefined ? {} : { validationHomeRoot }),
  });
} else {
  process.stderr.write("usage: serve-driver.ts serve\n");
  process.exitCode = 2;
}
