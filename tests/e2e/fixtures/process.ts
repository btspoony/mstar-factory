import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "vitest";

const HUB_DIR = fileURLToPath(new URL("../../../packages/hub/", import.meta.url));
const READY = /hub: listening on http:\/\/127\.0\.0\.1:(\d+)/;
/** Enough of a broken Hub's output to explain a failure; the rest is noise. */
const OUTPUT_LIMIT = 8_000;

export interface Exit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface SpawnedHub {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly port: number;
  /** Settles once the process is gone; `stop()` only sends the signal. */
  readonly exited: Promise<Exit>;
  stop(signal?: NodeJS.Signals): void;
  /** Everything the Hub printed so far, truncated. */
  output(): string;
}

interface Tracked {
  readonly child: ChildProcess;
  readonly exited: Promise<Exit>;
  output(): string;
}

/** Children started in this file, checked by `cleanupHubs` after every test. */
const tracked: Tracked[] = [];

/** The real `vite-node` bin, never the `.bin` shim: the spawned pid must be the Hub itself. */
function viteNodeBin(): string {
  const fromHub = createRequire(join(HUB_DIR, "package.json"));
  return join(dirname(fromHub.resolve("vite-node/package.json")), "vite-node.mjs");
}

/**
 * The spawned driver: the same `vite-node --script src/dev.ts` that `pnpm dev` runs, so the real
 * entry (`openLeaseDb` → `startServer` → `installShutdown`) is what the test kills and restarts.
 *
 * `options.path` replaces `PATH`, which is how the `GET /env` case runs without a toolchain.
 */
export async function startHub(
  stateDir: string,
  options: { readonly path?: string } = {},
): Promise<SpawnedHub> {
  const child = spawn(process.execPath, [viteNodeBin(), "--script", "src/dev.ts"], {
    cwd: HUB_DIR,
    env: {
      ...process.env,
      MSTAR_HUB_STATE_DIR: stateDir,
      MSTAR_HUB_PORT: "0",
      ...(options.path === undefined ? {} : { PATH: options.path }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error("hub: spawn returned no pid");

  let out = "";
  const append = (text: string): void => {
    if (out.length < OUTPUT_LIMIT) out += text;
  };
  const exited = new Promise<Exit>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  tracked.push({ child, exited, output: () => out });

  let port = 0;
  await new Promise<void>((resolve, reject) => {
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      append(chunk);
      const match = READY.exec(out);
      if (match !== null) {
        port = Number(match[1]);
        resolve();
      }
    });
    child.stderr!.setEncoding("utf8").on("data", append);
    child.once("error", reject);
    // A Hub that dies before listening fails the start with its own output, not a test timeout.
    void exited.then((exit) =>
      reject(new Error(`hub exited before listening (${exit.code ?? exit.signal}):\n${out}`)),
    );
  });

  return {
    child,
    pid,
    port,
    exited,
    stop: (signal: NodeJS.Signals = "SIGTERM") => {
      child.kill(signal);
    },
    output: () => out,
  };
}

/**
 * The file's `afterEach`: a child still running is a leak — kill it and fail the test. Output is
 * printed for a failed test too, so a red run explains itself.
 */
export async function cleanupHubs(context: TestContext): Promise<void> {
  const started = tracked.splice(0);
  const leaked: Tracked[] = [];
  for (const hub of started) {
    if (hub.child.exitCode === null && hub.child.signalCode === null) {
      hub.child.kill("SIGKILL");
      await hub.exited;
      leaked.push(hub);
    }
  }
  if (context.task.result?.state === "fail" || leaked.length > 0) {
    for (const hub of started) console.error(`--- hub ${hub.child.pid} ---\n${hub.output()}`);
  }
  if (leaked.length > 0) {
    const pids = leaked.map((hub) => hub.child.pid).join(", ");
    throw new Error(`hub process(es) still running after the test: ${pids}`);
  }
}
