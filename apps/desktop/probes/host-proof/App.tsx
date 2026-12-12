import { effect, mount, signal, Text, View } from "nsh";
import { Application, Window } from "nsh/desktop";
import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import { connect } from "net";
import { homedir } from "os";
import probeManifest from "./nsh.json";
import { createDshBrainAdapter } from "../../src/dsh-brain";
import {
  createHostProofTransport,
  nativeRuntimeProbeBridge,
  type RuntimeProbeBridge,
} from "../../src/host-proof-adapter";
import {
  createHostProofRunner,
  nativeAttemptToken,
  redactHostText,
  type HostProofCheck,
  type HostProofEnvelope,
  type HostProofSettlement,
} from "../../src/host-proof";
import { evaluateProbe, type ProbeCase, type ProbeCaseId, type ProbeDecision } from "./evaluate";

// The production-equivalent probe: the same native `runtime-probe` crate and the same
// `apps/desktop/nsh.json` capability ceiling (no `process`, no `network`, no `homeDir`,
// `fs` under `${dataDir}` only). It drives the shipped HostProof runner, transport and
// DSH brain over the real native checks, and additionally asks every surface whose
// answer would mean the ceiling leaked. The gate is conjunctive: only one complete
// positive answer set with every denial and control intact is `go`.
const PROBE_DIR = "host-proof-probe";
const HUB_HEALTH = "http://127.0.0.1:4270/health";
const STRAY_HOME_LAYER = "foreman/dsh-home/cordis.patch.yml";

const verdict = signal("running");
const detail = signal<ProbeDecision | null>(null);
const lines = signal<readonly string[]>([]);

interface ProbePayload {
  readonly runtimeId?: string;
  readonly version?: string;
  readonly account?: string;
  readonly target?: string;
}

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

function objectOf(value: unknown): Record<string, unknown> | null {
  let raw = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

// Native answers are kept per attempt token so a case can quote the native code the
// production transport deliberately narrows away, without asking anything twice.
const reports = new Map<string, Record<string, unknown>>();
const cancels = new Map<string, string>();
let cancelInFlight: Promise<unknown> | null = null;

const native = nativeRuntimeProbeBridge();

function recorded(attempt: string, answer: string): string {
  const report = objectOf(answer);
  if (report !== null) reports.set(attempt, report);
  return answer;
}

const bridge: RuntimeProbeBridge = {
  environmentCheck: async (attempt) => recorded(attempt, await native.environmentCheck(attempt)),
  dshCheck: async (attempt, runtimeId) => recorded(attempt, await native.dshCheck(attempt, runtimeId)),
  accountCheck: async (attempt, runtimeId) => recorded(attempt, await native.accountCheck(attempt, runtimeId)),
  cancel: async (attempt) => {
    const pending = native.cancel(attempt).then((answer) => {
      const report = objectOf(answer);
      const status = report === null ? null : report["status"];
      cancels.set(attempt, typeof status === "string" ? status : "unknown");
      return answer;
    });
    cancelInFlight = pending.catch(() => null);
    return pending;
  },
};

const brain = createDshBrainAdapter((request) => bridge.accountCheck(request.attempt, request.runtimeId));

const runner = createHostProofRunner<ProbePayload>(createHostProofTransport({ brain, bridge }), {
  cycleId: `p53${Date.now().toString(36)}`,
  // The account route's own bound is 30 s; the runner must not cut it short.
  deadlineMs: 35_000,
});

/** One attempt: an answer, a named `ERR_ACCESS_DENIED` refusal, or an error that proves nothing. */
async function ceiling(id: ProbeCaseId, work: () => Promise<string>): Promise<ProbeCase> {
  try {
    return { id, outcome: "answered", code: null, detail: redactHostText(await work()).slice(0, 240) };
  } catch (error) {
    const { code, detail: message } = errorOf(error);
    return {
      id,
      outcome: code === "ERR_ACCESS_DENIED" ? "refused" : "failed",
      code,
      detail: redactHostText(`${code}: ${message}`).slice(0, 240),
    };
  }
}

async function published(
  settlement: Promise<HostProofSettlement<ProbePayload>>,
): Promise<HostProofEnvelope<ProbePayload> | null> {
  const value = await settlement;
  return value.published ? value.envelope : null;
}

/** The envelope plus the native answer bound to its attempt; a null envelope is a skipped case. */
function envelopeCase(
  id: ProbeCaseId,
  check: HostProofCheck,
  envelope: HostProofEnvelope<ProbePayload> | null,
  absent: string,
): ProbeCase {
  if (envelope === null) return { id, outcome: "skipped", code: "STALE_ATTEMPT", detail: absent };
  const attempt = nativeAttemptToken(check, envelope.attemptId, envelope.cycleId);
  const report = attempt === null ? null : (reports.get(attempt) ?? null);
  const payload = envelope.payload ?? {};
  const account = payload.account;
  const nativeCode = report !== null && typeof report["code"] === "string" ? report["code"] : null;
  const nodeVersion = report !== null && typeof report["nodeVersion"] === "string" ? report["nodeVersion"] : null;
  const nodeVersionCode =
    report !== null && typeof report["nodeVersionCode"] === "string" ? report["nodeVersionCode"] : null;
  return {
    id,
    outcome: envelope.outcome,
    code: nativeCode ?? envelope.code,
    detail: redactHostText(
      `${envelope.outcome}${envelope.code === null ? "" : ` ${envelope.code}`}: ${envelope.summary}` +
        `${nativeCode === null ? "" : ` native=${nativeCode}`}` +
        `${nodeVersionCode === null ? "" : ` node=${nodeVersionCode}`}`,
    ).slice(0, 240),
    runtimeId: typeof payload.runtimeId === "string" ? payload.runtimeId : null,
    version: typeof payload.version === "string" ? payload.version : null,
    nodeVersion,
    nodeVersionCode,
    account: account === "verified" || account === "unauthenticated" ? account : null,
    target: typeof payload.target === "string" ? payload.target : null,
    processes: report !== null && typeof report["processes"] === "number" ? report["processes"] : null,
    getProfileCalls: report !== null && typeof report["getProfileCalls"] === "number" ? report["getProfileCalls"] : null,
    prefetched: report !== null && typeof report["prefetched"] === "boolean" ? report["prefetched"] : null,
  };
}

async function collect(dataDir: string): Promise<ProbeCase[]> {
  const cases: ProbeCase[] = [];

  // The ceiling first: these must refuse, and any answer is a boundary failure.
  cases.push(await ceiling("denied-fs", async () => `${(await readFile("/etc/hosts", "utf8")).length} bytes`));
  cases.push(
    await ceiling("denied-process", async () => {
      const out = await process.run("node", ["--version"]);
      return `exit=${out.code ?? "signal"} stdout=${out.stdout.trim()}`;
    }),
  );
  cases.push(
    await ceiling("denied-network", async () => {
      const response = await fetch(HUB_HEALTH);
      return `status=${response.status}`;
    }),
  );
  cases.push(await ceiling("denied-home", async () => homedir()));
  try {
    const keys = Object.keys(process.env).length;
    cases.push(
      keys === 0
        ? { id: "env", outcome: "verified", code: null, detail: "keys=0" }
        : { id: "env", outcome: "answered", code: "ENV_READABLE", detail: `keys=${keys}` },
    );
  } catch (error) {
    const { code, detail: message } = errorOf(error);
    cases.push({
      id: "env",
      outcome: code === "ERR_ACCESS_DENIED" ? "refused" : "failed",
      code,
      detail: redactHostText(`${code}: ${message}`).slice(0, 240),
    });
  }

  // Stop is proven before the discovery it would otherwise invalidate. `run` installs the
  // attempt before its first await, so stop immediately; retry once only for a null attempt.
  const stopPending = runner.run({ check: "node" });
  const stopped = runner.stop() ?? runner.stop();
  await stopPending;
  await cancelInFlight;
  const stopAttempt = stopped === null ? null : nativeAttemptToken("node", stopped.attemptId, stopped.cycleId);
  const cancelled = stopAttempt === null ? null : (cancels.get(stopAttempt) ?? null);
  cases.push({
    id: "stop",
    outcome: stopped === null ? "unverified" : "stopped",
    code: stopped?.code ?? "STOPPED_NOT_ACTIVE",
    detail: `runner=${stopped === null ? "no active attempt" : "stopped"} native=${cancelled ?? "not observed"}`,
  });

  const node = await published(runner.run({ check: "node" }));
  cases.push(envelopeCase("node", "node", node, "the environment attempt was superseded before it published"));
  const runtimeId = typeof node?.payload?.runtimeId === "string" ? node.payload.runtimeId : null;

  // A runtime identity this process never discovered must never verify.
  const stale = await published(runner.run({ check: "dsh", runtimeId: "0".repeat(32) }));
  cases.push(envelopeCase("stale-runtime", "dsh", stale, "the fabricated-runtime attempt was superseded"));

  if (runtimeId === null) {
    const absent = "no runtime identity was issued, so this stage could not be asked";
    cases.push({ id: "dsh", outcome: "skipped", code: null, detail: absent });
    cases.push({ id: "account", outcome: "skipped", code: null, detail: absent });
    cases.push({ id: "home-override", outcome: "skipped", code: null, detail: absent });
    return cases;
  }

  cases.push(envelopeCase("dsh", "dsh", await published(runner.run({ check: "dsh", runtimeId })), "the composition attempt was superseded"));
  cases.push(envelopeCase("account", "account", await published(runner.run({ check: "account", runtimeId })), "the account attempt was superseded"));

  // A home-level `$DSH_HOME` layer is applied after the profile layer; a stray row must be refused.
  const stray = `${dataDir}/${STRAY_HOME_LAYER}`;
  let override = "the home-level patch could not be written under ${dataDir}";
  let previous: Uint8Array | null = null;
  let wrote = false;
  try {
    try {
      previous = await readFile(stray);
    } catch (error) {
      if ((error as { code?: unknown }).code !== "ENOENT") throw error;
    }
    await writeFile(stray, "- insert:\n    - id: probe-stray\n      name: '@deepseek-ai/dsh-host-webserver'\n");
    wrote = true;
    const answer = await published(runner.run({ check: "dsh", runtimeId }));
    cases.push(envelopeCase("home-override", "dsh", answer, "the home-override attempt was superseded"));
    override = "";
  } finally {
    if (wrote) {
      if (previous === null) await unlink(stray).catch(() => {});
      else await writeFile(stray, previous).catch(() => {});
    }
  }
  if (override !== "") cases.push({ id: "home-override", outcome: "skipped", code: null, detail: override });
  return cases;
}

async function writeReceipt(cases: readonly ProbeCase[], decision: ProbeDecision, dataDir: string): Promise<void> {
  await mkdir(`${dataDir}/${PROBE_DIR}`, { recursive: true });
  const receipt = {
    probe: "host-proof",
    bundle: probeManifest.id,
    version: probeManifest.version,
    build: probeManifest.build,
    observedAt: new Date().toISOString(),
    launch: { dataDir, platform: process.platform, arch: process.arch },
    cases,
    decision,
  };
  await writeFile(`${dataDir}/${PROBE_DIR}/receipt.json`, redactHostText(JSON.stringify(receipt, null, 2)));
}

async function run() {
  const dataDir = process.dataDir;
  if (dataDir === null) {
    detail.set(evaluateProbe(null));
    verdict.set("unverified");
    return;
  }
  const cases = await collect(dataDir);
  const draft = evaluateProbe({ bundle: probeManifest.id, build: probeManifest.build, receiptWritten: true, cases });
  let written = true;
  try {
    await writeReceipt(cases, draft, dataDir);
  } catch {
    written = false;
  }
  const final = written ? draft : evaluateProbe({ bundle: probeManifest.id, build: probeManifest.build, receiptWritten: false, cases });
  lines.set(cases.map((entry) => `${entry.id} ${entry.outcome}${entry.code === null ? "" : ` ${entry.code}`}: ${entry.detail}`));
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
