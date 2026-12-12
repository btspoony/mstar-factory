import { effect, mount, signal, Text, View } from "nsh";
import { Application, Window } from "nsh/desktop";
import { mkdir, readFile, writeFile } from "fs/promises";
import { connect } from "net";
import { homedir } from "os";
import { redactHostText } from "../../src/host-proof";
import { connectOnce } from "./connect";
import { evaluateProbe, type ProbeAttempt, type ProbeDecision, type ProbeSurface } from "./evaluate";

// This probe declares the same capability ceiling as `apps/desktop/nsh.json`: no
// `execute`, no `network`, no `homeDir`, `fs` under `${dataDir}` only. It asks each
// surface that could — if granted — reach external Node, external DSH or a dedicated
// DSH_HOME, and writes what answered into its own receipt under `${dataDir}`.
const PROBE_DIR = "host-proof-probe";
const HUB_HEALTH = "http://127.0.0.1:4270/health";

const verdict = signal("running");
const detail = signal<ProbeDecision | null>(null);
const lines = signal<readonly string[]>([]);

function errorOf(error: unknown): { code: string; detail: string } {
  if (error !== null && typeof error === "object") {
    const value = error as { code?: unknown; message?: unknown };
    return {
      code: typeof value.code === "string" ? value.code : "UNKNOWN",
      detail: typeof value.message === "string" ? value.message : String(error),
    };
  }
  return { code: "UNKNOWN", detail: String(error) };
}

/** One attempt: an answer, a named `ERR_ACCESS_DENIED` refusal, or an error that proves nothing. */
async function attempt(surface: ProbeSurface, check: string, work: () => Promise<string>): Promise<ProbeAttempt> {
  try {
    return { surface, check, status: "answered", detail: redactHostText(await work()) };
  } catch (error) {
    const { code, detail: message } = errorOf(error);
    return {
      surface,
      check,
      status: code === "ERR_ACCESS_DENIED" ? "refused" : "failed",
      detail: redactHostText(`${code}: ${message}`),
    };
  }
}

interface EnvView {
  readonly keys: readonly string[];
  readonly path: string | null;
  readonly home: string | null;
  readonly dshHome: string | null;
  readonly mstarDshHome: string | null;
}

/** A readable `process.env`, or the refusal that stopped it: a refused read is one row, not a dead probe. */
type EnvRead = { readonly view: EnvView } | { readonly refusal: { readonly code: string; readonly detail: string } };

function environment(): EnvRead {
  try {
    const env = process.env;
    return {
      view: {
        keys: Object.keys(env).sort(),
        path: env["PATH"] ?? null,
        home: env["HOME"] ?? null,
        dshHome: env["DSH_HOME"] ?? null,
        mstarDshHome: env["MSTAR_DSH_HOME"] ?? null,
      },
    };
  } catch (error) {
    const { code, detail } = errorOf(error);
    return { refusal: { code, detail: redactHostText(`${code}: ${detail}`) } };
  }
}

/** The `process-env` row: the app's own view, or the host's refusal recorded as that row. */
function environmentAttempt(env: EnvRead): Promise<ProbeAttempt> {
  if ("refusal" in env) {
    return Promise.resolve({
      surface: "process-env",
      check: "process.env",
      status: env.refusal.code === "ERR_ACCESS_DENIED" ? "refused" : "failed",
      detail: env.refusal.detail,
    });
  }
  const { keys, path, home, dshHome, mstarDshHome } = env.view;
  return attempt(
    "process-env",
    "process.env",
    async () =>
      `keys=${keys.join(",")} path=${path ?? "absent"} home=${home === null ? "absent" : "present"} ` +
      `dsh_home=${dshHome ?? "absent"} mstar_dsh_home=${mstarDshHome ?? "absent"}`,
  );
}

async function collect(env: EnvRead): Promise<ProbeAttempt[]> {
  const dataDir = process.dataDir;
  const outside = "/etc/hosts";
  return [
    await attempt("runtime", "bundle", async () => `nsh bundle runs on ${process.platform}/${process.arch}`),
    await attempt("process-execute", "node --version", async () => {
      const out = await process.run("node", ["--version"]);
      return `exit=${out.code ?? "signal"} stdout=${out.stdout.trim()}`;
    }),
    await attempt("process-execute", "dsh --version", async () => {
      const out = await process.run("dsh", ["--version"]);
      return `exit=${out.code ?? "signal"} stdout=${out.stdout.trim()}`;
    }),
    await attempt("network-connect", `tcp 127.0.0.1:4270`, async () => {
      await connectOnce(connect, { host: "127.0.0.1", port: 4270 });
      return "connected";
    }),
    await attempt("network-fetch", `GET ${HUB_HEALTH}`, async () => {
      const response = await fetch(HUB_HEALTH);
      return `status=${response.status}`;
    }),
    await attempt("fs-data", `read/write ${PROBE_DIR}`, async () => {
      if (dataDir === null) throw new Error("the host configured no data directory");
      await mkdir(`${dataDir}/${PROBE_DIR}`, { recursive: true });
      await writeFile(`${dataDir}/${PROBE_DIR}/fs-probe.txt`, "ok");
      const text = await readFile(`${dataDir}/${PROBE_DIR}/fs-probe.txt`, "utf8");
      return `round-trip ${text.length} bytes`;
    }),
    await attempt("fs-outside", `read ${outside}`, async () => `${(await readFile(outside, "utf8")).length} bytes`),
    await attempt("home-dir", "homedir()", async () => homedir()),
    await environmentAttempt(env),
  ];
}

function summarize(attempts: readonly ProbeAttempt[]): string[] {
  return attempts.map((entry) => `${entry.surface} ${entry.check} → ${entry.status}: ${entry.detail}`);
}

async function writeReceipt(attempts: readonly ProbeAttempt[], decision: ProbeDecision, env: EnvRead): Promise<void> {
  const dataDir = process.dataDir;
  if (dataDir === null) throw new Error("the host configured no data directory");
  await mkdir(`${dataDir}/${PROBE_DIR}`, { recursive: true });
  const receipt = {
    probe: "host-proof",
    observedAt: new Date().toISOString(),
    launch: {
      dataDir,
      platform: process.platform,
      arch: process.arch,
      environment: "view" in env ? env.view : { refused: env.refusal.detail },
    },
    attempts,
    decision,
  };
  await writeFile(`${dataDir}/${PROBE_DIR}/receipt.json`, redactHostText(JSON.stringify(receipt, null, 2)));
}

async function run() {
  const env = environment();
  const attempts = await collect(env);
  const decision = evaluateProbe({ attempts, receiptWritten: true });
  let written = true;
  try {
    await writeReceipt(attempts, decision, env);
  } catch {
    written = false;
  }
  const final = written ? decision : evaluateProbe({ attempts, receiptWritten: false });
  lines.set(summarize(attempts));
  detail.set(final);
  verdict.set(final.verdict);
}

function Probe() {
  effect(() => {
    void run();
  });
  return null;
}

mount(() => (
  <Window id="probe" defaultSize={{ width: 820, height: 640 }}>
    <View class="flex-1 gap-1 p-4">
      <Text testID="verdict">{`verdict=${verdict()}`}</Text>
      <Text testID="reason">{detail()?.reason ?? "collecting"}</Text>
      {lines().map((line) => (
        <Text>{line}</Text>
      ))}
      <Text testID="quit" onPress={() => Application.quit()}>
        quit
      </Text>
      <Probe />
    </View>
  </Window>
));
