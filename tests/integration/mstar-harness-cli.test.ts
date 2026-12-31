/**
 * Unconditional real Node/Vitest integration test driving `createMstarViewBridge()`
 * through a thin `node:child_process` + `node:fs` `FactoryExecPort` adapter against
 * the installed `mstar-harness 7.0.0` binary over two isolated temp `.mstar/` roots.
 *
 * Zero skips, zero early returns, zero mocks of `mstar-harness`.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { type FSWatcher, existsSync, realpathSync, watch } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type {
  FactoryExecPort,
  FactoryExecResult,
  MstarStatusSnapshotRequest,
  MstarViewDataResult,
  MstarViewDecideRequest,
  MstarViewDecisionsRequest,
  MstarViewListRequest,
  MstarViewServeStartRequest,
  MstarViewServeStartResult,
  MstarViewServeStopRequest,
  MstarViewServeStopResult,
  StartMstarWatchRequest,
  StartWatchResult,
  WatchEventEntry,
} from "../../apps/desktop/src/factory-exec.ts";
import { createMstarViewBridge } from "../../apps/desktop/src/mstar-view-bridge.ts";

const execFileAsync = promisify(execFile);
const CLI_BINARY = "mstar-harness";
const CLI_MAX_BUFFER = 4 * 1024 * 1024;
const SERVE_START_TIMEOUT_MS = 10_000;
const WATCH_SUBDIRS = ["notes", "evidence", "runs"] as const;

interface CliFailureRecord {
  readonly command: readonly string[];
  readonly stdout: string;
  readonly stderr: string;
  readonly errorCode: string | null;
  readonly message: string;
}

interface ServeEntry {
  readonly child: ChildProcess;
  readonly origin: string;
  readonly token: string | null;
}

interface WatchEntry {
  readonly watchers: FSWatcher[];
  readonly events: WatchEventEntry[];
  readonly watchedSubdirs: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractCliError(stdout: string, stderr: string): {
  errorCode: string | null;
  message: string;
} {
  for (const stream of [stdout, stderr]) {
    const trimmed = stream.trim();
    if (!trimmed) continue;
    const parsed = parseJsonSafe(trimmed);
    if (!isRecord(parsed)) continue;
    const err = isRecord(parsed.error) ? parsed.error : null;
    const codeCandidate =
      (err && typeof err.code === "string" ? err.code : null) ??
      (typeof parsed.code === "string" ? parsed.code : null);
    const msgCandidate =
      (err && typeof err.message === "string" ? err.message : null) ??
      (typeof parsed.message === "string" ? parsed.message : null) ??
      trimmed;
    return { errorCode: codeCandidate, message: msgCandidate };
  }
  return { errorCode: null, message: stderr.trim() || stdout.trim() };
}

function extractServeInfoFromLine(line: string): { origin: string; token: string | null } | null {
  const parsed = parseJsonSafe(line.trim());
  if (!isRecord(parsed)) return null;
  const source = isRecord(parsed.data) ? parsed.data : parsed;
  const rawOrigin =
    typeof source.origin === "string"
      ? source.origin
      : typeof source.url === "string"
        ? source.url
        : null;
  if (!rawOrigin) return null;
  let url: URL;
  try {
    url = new URL(rawOrigin);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") return null;
  const token =
    typeof source.token === "string" && source.token.length > 0
      ? source.token
      : url.searchParams.get("token");
  return { origin: url.origin, token };
}

function serverKeyForHarness(harnessPath: string): string {
  const canonical = existsSync(harnessPath) ? realpathSync(harnessPath) : harnessPath;
  const digest = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  return `view_${digest}`;
}

async function runCliJson(
  args: readonly string[],
): Promise<
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly failure: CliFailureRecord }
> {
  try {
    const { stdout } = await execFileAsync(CLI_BINARY, [...args], {
      maxBuffer: CLI_MAX_BUFFER,
      timeout: 15_000,
    });
    const parsed = parseJsonSafe(stdout);
    if (parsed === null) {
      return {
        ok: false,
        failure: {
          command: args,
          stdout,
          stderr: "",
          errorCode: null,
          message: "mstar-harness returned non-JSON stdout",
        },
      };
    }
    return { ok: true, data: parsed };
  } catch (error) {
    const err = error as { stdout?: unknown; stderr?: unknown; message?: unknown };
    const stdout = typeof err.stdout === "string" ? err.stdout : "";
    const stderr = typeof err.stderr === "string" ? err.stderr : "";
    const extracted = extractCliError(stdout, stderr);
    return {
      ok: false,
      failure: {
        command: args,
        stdout,
        stderr,
        errorCode: extracted.errorCode,
        message: extracted.message || (typeof err.message === "string" ? err.message : String(error)),
      },
    };
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }, 2_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

function createNodeMstarFactoryExec(repoHarnessMap: ReadonlyMap<string, string>): {
  readonly port: FactoryExecPort;
  readonly lastDecideFailure: () => CliFailureRecord | null;
  readonly lastWatchResult: () => StartWatchResult | null;
  readonly cleanup: () => Promise<void>;
} {
  const servers = new Map<string, ServeEntry>();
  const watches = new Map<string, WatchEntry>();
  let watchSeq = 0;
  let lastDecideErr: CliFailureRecord | null = null;
  let lastWatch: StartWatchResult | null = null;

  const resolveHarness = (req?: {
    readonly harnessPath?: string;
    readonly repoHandle?: string;
  }): string | undefined => {
    if (req?.harnessPath) return req.harnessPath;
    if (req?.repoHandle) return repoHarnessMap.get(req.repoHandle);
    return undefined;
  };

  const unused = async <T>(): Promise<FactoryExecResult<T>> => ({
    ok: false,
    code: "IO_FAILED",
  });

  const stopOneServer = async (serverKey: string): Promise<number> => {
    const entry = servers.get(serverKey);
    if (!entry) return 0;
    servers.delete(serverKey);
    await stopChild(entry.child);
    return 1;
  };

  const port: FactoryExecPort = {
    attachRepo: unused,
    rehydrateRepos: unused,
    verifyRepo: unused,
    detachRepo: unused,
    createWorktree: unused,
    openWorktree: unused,
    worktreeStatus: unused,
    diffSummary: unused,
    worktreeHead: unused,
    removeWorktree: unused,
    probeHcVersion: unused,
    sendToWorker: unused,
    listWorkers: unused,
    readWorker: unused,
    killWorker: unused,

    mstarStatusSnapshot: async (req?: MstarStatusSnapshotRequest) => {
      const harness = resolveHarness(req);
      const args = ["status", "snapshot"];
      if (harness) args.push("--harness", harness);
      if (req?.root) args.push("--root", req.root);
      if (req?.pending) args.push("--pending");
      const res = await runCliJson(args);
      if (!res.ok) return { ok: false, code: "IO_FAILED" };
      return {
        ok: true,
        value: {
          supported: true,
          fallbackRequired: false,
          data: res.data,
        },
      };
    },

    mstarViewList: async (req?: MstarViewListRequest): Promise<FactoryExecResult<MstarViewDataResult>> => {
      const harness = resolveHarness(req);
      const args = ["view", "list"];
      if (harness) args.push("--harness", harness);
      if (req?.root) args.push("--root", req.root);
      if (req?.pending) args.push("--pending");
      const res = await runCliJson(args);
      if (!res.ok) return { ok: false, code: "IO_FAILED" };
      return { ok: true, value: { data: res.data } };
    },

    mstarViewDecisions: async (
      req?: MstarViewDecisionsRequest,
    ): Promise<FactoryExecResult<MstarViewDataResult>> => {
      const harness = resolveHarness(req);
      const args = ["view", "decisions"];
      if (harness) args.push("--harness", harness);
      if (req?.bundle) args.push("--bundle", req.bundle);
      if (req?.pending) args.push("--pending");
      if (req?.since) args.push("--since", req.since);
      const res = await runCliJson(args);
      if (!res.ok) return { ok: false, code: "IO_FAILED" };
      return { ok: true, value: { data: res.data } };
    },

    mstarViewDecide: async (
      req: MstarViewDecideRequest,
    ): Promise<FactoryExecResult<MstarViewDataResult>> => {
      lastDecideErr = null;
      if (req.humanConfirmed !== true || req.source !== "owner_click") {
        return { ok: false, code: "INVALID_INPUT" };
      }
      const harness = resolveHarness(req);
      const args = [
        "view",
        "decide",
        "--bundle",
        req.bundle,
        "--key",
        req.key,
        "--revision",
        String(req.revision),
        "--action",
        req.action,
      ];
      if (req.option !== undefined) args.push("--option", req.option);
      if (req.note !== undefined) args.push("--note", req.note);
      if (req.supersedes !== undefined) args.push("--supersedes", req.supersedes);
      if (harness) args.push("--harness", harness);
      const res = await runCliJson(args);
      if (!res.ok) {
        lastDecideErr = res.failure;
        return { ok: false, code: "IO_FAILED" };
      }
      return { ok: true, value: { data: res.data } };
    },

    mstarViewServeStart: async (
      req?: MstarViewServeStartRequest,
    ): Promise<FactoryExecResult<MstarViewServeStartResult>> => {
      const harness = resolveHarness(req);
      if (!harness) return { ok: false, code: "INVALID_INPUT" };
      const serverKey = serverKeyForHarness(harness);
      const existing = servers.get(serverKey);
      if (existing && existing.child.exitCode === null && existing.child.signalCode === null) {
        return {
          ok: true,
          value: {
            serverKey,
            origin: existing.origin,
            token: existing.token,
            reused: true,
          },
        };
      }
      if (existing) {
        servers.delete(serverKey);
        await stopChild(existing.child);
      }

      const args = [
        "view",
        "serve",
        "--bind",
        "127.0.0.1",
        "--port",
        "0",
        "--lang",
        req?.lang ?? "zh",
        "--harness",
        harness,
      ];
      const child = spawn(CLI_BINARY, args, {
        stdio: ["ignore", "pipe", "pipe"],
      });

      const started = await new Promise<{ origin: string; token: string | null } | null>(
        (resolve) => {
          let settled = false;
          let stdoutBuf = "";
          let stderrBuf = "";
          const finish = (value: { origin: string; token: string | null } | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
          };
          const timer = setTimeout(() => finish(null), SERVE_START_TIMEOUT_MS);
          const scan = (chunk: string, isErr: boolean) => {
            if (isErr) stderrBuf += chunk;
            else stdoutBuf += chunk;
            const text = isErr ? stderrBuf : stdoutBuf;
            const lines = text.split(/\r?\n/);
            const remainder = lines.pop() ?? "";
            if (isErr) stderrBuf = remainder;
            else stdoutBuf = remainder;
            for (const line of lines) {
              const info = extractServeInfoFromLine(line);
              if (info !== null) {
                finish(info);
                return;
              }
            }
          };
          child.stdout?.setEncoding("utf8");
          child.stderr?.setEncoding("utf8");
          child.stdout?.on("data", (d: string) => scan(d, false));
          child.stderr?.on("data", (d: string) => scan(d, true));
          child.once("error", () => finish(null));
          child.once("exit", () => finish(null));
        },
      );

      if (started === null) {
        await stopChild(child);
        return { ok: false, code: "IO_FAILED" };
      }

      servers.set(serverKey, {
        child,
        origin: started.origin,
        token: started.token,
      });
      return {
        ok: true,
        value: {
          serverKey,
          origin: started.origin,
          token: started.token,
          reused: false,
        },
      };
    },

    mstarViewServeStop: async (
      req?: MstarViewServeStopRequest,
    ): Promise<FactoryExecResult<MstarViewServeStopResult>> => {
      if (req?.serverKey) {
        const count = await stopOneServer(req.serverKey);
        return { ok: true, value: { stopped: true, count } };
      }
      const harness = resolveHarness(req);
      if (harness) {
        const count = await stopOneServer(serverKeyForHarness(harness));
        return { ok: true, value: { stopped: true, count } };
      }
      const keys = Array.from(servers.keys());
      let count = 0;
      for (const key of keys) {
        count += await stopOneServer(key);
      }
      return { ok: true, value: { stopped: true, count } };
    },

    startMstarWatch: async (
      req: StartMstarWatchRequest,
    ): Promise<FactoryExecResult<StartWatchResult>> => {
      const harness = resolveHarness(req);
      if (!harness) return { ok: false, code: "INVALID_INPUT" };
      watchSeq += 1;
      const watchId = `watch_${watchSeq}`;
      const watchers: FSWatcher[] = [];
      const events: WatchEventEntry[] = [];
      const watchedSubdirs: string[] = [];

      for (const subdir of WATCH_SUBDIRS) {
        const targetDir = join(harness, subdir);
        if (!existsSync(targetDir)) continue;
        const watcher = watch(targetDir, { recursive: true }, (eventType, fileName) => {
          const rel = typeof fileName === "string" ? fileName : "";
          const baseName = rel ? rel.split(/[\\/]/).pop() ?? rel : undefined;
          events.push({
            path: rel ? join(targetDir, rel) : targetDir,
            ...(baseName ? { fileName: baseName } : {}),
            kind: eventType,
          });
        });
        watchers.push(watcher);
        watchedSubdirs.push(subdir);
      }

      watches.set(watchId, { watchers, events, watchedSubdirs });
      const result: StartWatchResult = {
        watchId,
        kind: "mstar",
        watchedSubdirs,
      };
      lastWatch = result;
      return { ok: true, value: result };
    },

    drainWatchEvents: async (req) => {
      const entry = watches.get(req.watchId);
      if (!entry) return { ok: false, code: "INVALID_INPUT" };
      const drained = entry.events.splice(0, req.maxEvents ?? entry.events.length);
      return {
        ok: true,
        value: {
          watchId: req.watchId,
          events: drained,
          dropped: 0,
        },
      };
    },

    stopWatch: async (req) => {
      if (req?.watchId) {
        const entry = watches.get(req.watchId);
        if (!entry) return { ok: true, value: { stopped: true, count: 0 } };
        watches.delete(req.watchId);
        for (const watcher of entry.watchers) watcher.close();
        return { ok: true, value: { stopped: true, count: 1 } };
      }
      const entries = Array.from(watches.values());
      watches.clear();
      for (const entry of entries) {
        for (const watcher of entry.watchers) watcher.close();
      }
      return { ok: true, value: { stopped: true, count: entries.length } };
    },
  };

  return {
    port,
    lastDecideFailure: () => lastDecideErr,
    lastWatchResult: () => lastWatch,
    cleanup: async () => {
      await port.stopWatch?.({});
      await port.mstarViewServeStop?.({});
    },
  };
}

async function seedProject(
  rootDir: string,
  marker: string,
  relBundle: string,
): Promise<string> {
  const harness = join(rootDir, ".mstar");
  const bundleDir = join(harness, "notes", relBundle);
  await mkdir(join(harness, "runs"), { recursive: true });
  await mkdir(join(harness, "evidence"), { recursive: true });
  await mkdir(bundleDir, { recursive: true });

  await execFileAsync("git", ["init", "-b", "main"], { cwd: rootDir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: rootDir });
  await execFileAsync("git", ["config", "user.name", "Integration Test"], { cwd: rootDir });
  await writeFile(join(rootDir, "README.md"), `# ${marker}\n`);
  await execFileAsync("git", ["add", "README.md"], { cwd: rootDir });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: rootDir });
  const { stdout: headOut } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: rootDir });
  const headSha = headOut.trim();

  await execFileAsync(
    CLI_BINARY,
    [
      "run",
      "init",
      "--id",
      "r-active",
      "--base",
      headSha,
      "--target",
      "main",
      "--mode",
      "single",
      "--harness",
      harness,
    ],
    { maxBuffer: CLI_MAX_BUFFER, timeout: 15_000 },
  );

  await mkdir(join(harness, "runs", "r-stopped"), { recursive: true });
  await writeFile(
    join(harness, "runs", "r-stopped", "ledger.json"),
    JSON.stringify({
      version: 1,
      id: "r-stopped",
      createdAt: "2026-12-31T00:00:00.000Z",
      updatedAt: "2026-12-31T00:00:00.000Z",
      base: headSha,
      target: "main",
      mode: "single",
      plan: "p2",
      status: "stopped",
      archived: null,
      tracks: [],
    }),
  );

  await writeFile(
    join(bundleDir, "goal-contract.md"),
    [
      "---",
      "revision: r1",
      "process_lang: zh",
      "decisions:",
      "  - key: lock-dir",
      "    kind: lock",
      "    title: Lock direction",
      "    prompt: Lock this direction?",
      "    status: open",
      "  - key: pick-one",
      "    kind: choice",
      "    title: Pick one option",
      "    prompt: Which option?",
      "    status: open",
      "    options:",
      "      - id: opt-a",
      "        label: Option A",
      "      - id: opt-b",
      "        label: Option B",
      "---",
      `# ${marker}`,
      `Unique marker: ${marker}`,
      "",
    ].join("\n"),
  );

  return harness;
}

function collectSetCookieHeader(headers: Headers): string {
  const values =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : headers.get("set-cookie")
        ? [headers.get("set-cookie") as string]
        : [];
  const pairs = values
    .map((raw) => raw.split(";")[0]?.trim() ?? "")
    .filter((pair) => pair.includes("="));
  return pairs.join("; ");
}

async function waitForWatchRefresh(
  bridge: ReturnType<typeof createMstarViewBridge>,
  expectedSuffix: string,
  timeoutMs = 5_000,
): Promise<{ changedPaths: readonly string[]; refreshed: boolean }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const drained = await bridge.drainWatch();
    if (
      drained.refreshed &&
      drained.changedPaths.some((p) => p.endsWith(expectedSuffix))
    ) {
      return drained;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { changedPaths: [], refreshed: false };
}

describe("mstar-harness 7.0.0 real CLI integration", () => {
  it("verifies runs[] snapshot, .mstar/runs watch, forced fallback normalization, decide rules, and dual view serve isolation", async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), "mstar-harness-int-"));
    const projA = join(tmpRoot, "proj-a");
    const projB = join(tmpRoot, "proj-b");
    const relA = "2026-12-31/demo-a";
    const relB = "2026-12-31/demo-b";
    const bundleA = `notes:${relA}`;
    const repoHarnessMap = new Map<string, string>();
    const adapter = createNodeMstarFactoryExec(repoHarnessMap);

    let bridgeA: ReturnType<typeof createMstarViewBridge> | null = null;
    let bridgeB: ReturnType<typeof createMstarViewBridge> | null = null;
    let sharedBridge: ReturnType<typeof createMstarViewBridge> | null = null;
    let fallbackBridge: ReturnType<typeof createMstarViewBridge> | null = null;

    try {
      await mkdir(projA, { recursive: true });
      await mkdir(projB, { recursive: true });
      const harnessA = await seedProject(projA, "PROJECT_A_MARKER", relA);
      const harnessB = await seedProject(projB, "PROJECT_B_MARKER", relB);
      repoHarnessMap.set("repo-a", harnessA);
      repoHarnessMap.set("repo-b", harnessB);

      bridgeA = createMstarViewBridge({
        factoryExec: adapter.port,
        harnessPath: harnessA,
      });
      bridgeB = createMstarViewBridge({
        factoryExec: adapter.port,
        harnessPath: harnessB,
      });

      // 1. bridgeA.refresh() unwraps real status snapshot runs[] (includes r-active, omits r-stopped).
      const snapA = await bridgeA.refresh();
      expect(snapA.ok).toBe(true);
      if (!snapA.ok) throw new Error(`snapshot failed: ${snapA.message}`);
      expect(snapA.snapshot.source).toBe("snapshot");
      const execution = snapA.snapshot.execution as {
        readonly runs?: readonly { readonly id: string; readonly status: string }[];
      };
      expect(Array.isArray(execution?.runs)).toBe(true);
      expect(execution.runs?.some((r) => r.id === "r-active" && r.status === "active")).toBe(true);
      expect(execution.runs?.some((r) => r.id === "r-stopped")).toBe(false);

      // 2. bridgeA.attachWatch() watches `runs` and drainWatch() detects writes and triggers refresh.
      const watchAttach = await bridgeA.attachWatch();
      expect(watchAttach.ok).toBe(true);
      expect(watchAttach.watchId).not.toBeNull();
      expect(adapter.lastWatchResult()?.watchedSubdirs).toContain("runs");

      await new Promise((resolve) => setTimeout(resolve, 150));
      const watchRunDir = join(harnessA, "runs", "r-watch");
      await mkdir(watchRunDir, { recursive: true });
      await writeFile(
        join(watchRunDir, "ledger.json"),
        JSON.stringify({
          version: 1,
          id: "r-watch",
          createdAt: "2026-12-31T00:00:00.000Z",
          updatedAt: "2026-12-31T00:00:00.000Z",
          base: "deadbeef",
          target: "main",
          mode: "single",
          plan: "p-watch",
          status: "active",
          archived: null,
          tracks: [],
        }),
      );
      const drained = await waitForWatchRefresh(bridgeA, "ledger.json");
      expect(drained.refreshed).toBe(true);
      expect(drained.changedPaths.some((p) => p.endsWith("ledger.json"))).toBe(true);

      // 3. Forced fallback path calls real `view list` + `view decisions --pending`.
      const fallbackExec: FactoryExecPort = {
        ...adapter.port,
        mstarStatusSnapshot: async () => ({
          ok: true,
          value: {
            supported: false,
            fallbackRequired: true,
            reason: "forced fallback test",
          },
        }),
      };
      fallbackBridge = createMstarViewBridge({
        factoryExec: fallbackExec,
        harnessPath: harnessA,
        pending: true,
      });
      const fallbackSnap = await fallbackBridge.refresh();
      expect(fallbackSnap.ok).toBe(true);
      if (!fallbackSnap.ok) throw new Error(`fallback failed: ${fallbackSnap.message}`);
      expect(fallbackSnap.snapshot.source).toBe("fallback");
      const review = fallbackSnap.snapshot.review as {
        readonly bundles?: readonly { readonly bundleId?: string; readonly deeplinkPath?: string }[];
        readonly pendingDecisions?: readonly unknown[];
        readonly records?: readonly unknown[];
      };
      expect(
        review.bundles?.some(
          (b) => b.bundleId === bundleA && b.deeplinkPath === `/p/notes/${relA}`,
        ),
      ).toBe(true);
      expect(Array.isArray(review.pendingDecisions)).toBe(true);
      expect((review.pendingDecisions?.length ?? 0) >= 2).toBe(true);
      expect(review.records).toEqual([]);

      // 4. decide() hard red line + real lock/choice/supersedes CLI contracts.
      const forbidden = await bridgeA.decide({
        bundle: bundleA,
        key: "lock-dir",
        revision: "r1",
        action: "lock-direction",
        humanConfirmed: false,
        source: "owner_click",
      });
      expect(forbidden.ok).toBe(false);
      if (!forbidden.ok) {
        expect(forbidden.code).toBe("AI_DECIDE_FORBIDDEN");
      }

      const badLock = await bridgeA.decide({
        bundle: bundleA,
        key: "lock-dir",
        revision: "r1",
        action: "lock-direction",
        option: "lock-direction",
        humanConfirmed: true,
        source: "owner_click",
      });
      expect(badLock.ok).toBe(false);
      expect(adapter.lastDecideFailure()?.errorCode).toBe("view.invalid-action");

      const goodLock = await bridgeA.decide({
        bundle: bundleA,
        key: "lock-dir",
        revision: "r1",
        action: "lock-direction",
        humanConfirmed: true,
        source: "owner_click",
      });
      expect(goodLock.ok).toBe(true);

      const firstChoice = await bridgeA.decide({
        bundle: bundleA,
        key: "pick-one",
        revision: "r1",
        action: "select",
        option: "opt-a",
        humanConfirmed: true,
        source: "owner_click",
      });
      expect(firstChoice.ok).toBe(true);
      if (!firstChoice.ok) throw new Error(`first choice failed: ${firstChoice.message}`);
      const firstDecisionId = (
        firstChoice.data as {
          readonly data?: { readonly receipt?: { readonly decisionId?: string } };
        }
      )?.data?.receipt?.decisionId;
      expect(typeof firstDecisionId).toBe("string");
      expect((firstDecisionId ?? "").length > 0).toBe(true);

      const noSupersedes = await bridgeA.decide({
        bundle: bundleA,
        key: "pick-one",
        revision: "r1",
        action: "select",
        option: "opt-b",
        humanConfirmed: true,
        source: "owner_click",
      });
      expect(noSupersedes.ok).toBe(false);
      expect(adapter.lastDecideFailure()?.errorCode).toBe("view.unknown-supersedes");

      const withSupersedes = await bridgeA.decide({
        bundle: bundleA,
        key: "pick-one",
        revision: "r1",
        action: "select",
        option: "opt-b",
        supersedes: firstDecisionId as string,
        humanConfirmed: true,
        source: "owner_click",
      });
      expect(withSupersedes.ok).toBe(true);

      // 5. Dual project `view serve` isolation (both dual bridges and a single shared bridge).
      const openA = await bridgeA.openNode({ deeplinkPath: `/p/notes/${relA}` });
      const openB = await bridgeB.openNode({ deeplinkPath: `/p/notes/${relB}` });
      expect(openA.ok).toBe(true);
      expect(openB.ok).toBe(true);
      if (!openA.ok) throw new Error(`openA failed: ${openA.message}`);
      if (!openB.ok) throw new Error(`openB failed: ${openB.message}`);

      expect(openA.origin).not.toBe(openB.origin);
      expect(openA.serverKey).not.toBe(openB.serverKey);

      sharedBridge = createMstarViewBridge({ factoryExec: adapter.port });
      const sharedOpenA = await sharedBridge.openNode({
        deeplinkPath: `/p/notes/${relA}`,
        repoHandle: "repo-a",
      });
      const sharedOpenB = await sharedBridge.openNode({
        deeplinkPath: `/p/notes/${relB}`,
        repoHandle: "repo-b",
      });
      expect(sharedOpenA.ok).toBe(true);
      expect(sharedOpenB.ok).toBe(true);
      if (!sharedOpenA.ok) throw new Error(`sharedOpenA failed: ${sharedOpenA.message}`);
      if (!sharedOpenB.ok) throw new Error(`sharedOpenB failed: ${sharedOpenB.message}`);
      expect(sharedOpenA.origin).toBe(openA.origin);
      expect(sharedOpenB.origin).toBe(openB.origin);
      expect(sharedOpenA.serverKey).toBe(openA.serverKey);
      expect(sharedOpenB.serverKey).toBe(openB.serverKey);
      expect(sharedOpenA.origin).not.toBe(sharedOpenB.origin);

      // Auth redirect + cookie session for A
      const authResA = await fetch(openA.url, { redirect: "manual" });
      expect(authResA.status).toBe(302);
      const cookieA = collectSetCookieHeader(authResA.headers);
      expect(cookieA.length > 0).toBe(true);
      const locationA = authResA.headers.get("location") ?? "/";
      const pageResA = await fetch(new URL(locationA, openA.origin), {
        headers: { cookie: cookieA },
      });
      expect(pageResA.status).toBe(200);

      const packetsResA = await fetch(`${openA.origin}/api/packets`, {
        headers: { cookie: cookieA },
      });
      expect(packetsResA.status).toBe(200);
      const packetsBodyA = await packetsResA.text();
      expect(packetsBodyA).toContain("demo-a");
      expect(packetsBodyA).not.toContain("demo-b");

      // Auth redirect + cookie session for B
      const authResB = await fetch(openB.url, { redirect: "manual" });
      expect(authResB.status).toBe(302);
      const cookieB = collectSetCookieHeader(authResB.headers);
      expect(cookieB.length > 0).toBe(true);
      const locationB = authResB.headers.get("location") ?? "/";
      const pageResB = await fetch(new URL(locationB, openB.origin), {
        headers: { cookie: cookieB },
      });
      expect(pageResB.status).toBe(200);

      const packetsResB = await fetch(`${openB.origin}/api/packets`, {
        headers: { cookie: cookieB },
      });
      expect(packetsResB.status).toBe(200);
      const packetsBodyB = await packetsResB.text();
      expect(packetsBodyB).toContain("demo-b");
      expect(packetsBodyB).not.toContain("demo-a");

      // Invalid deep link must return 403 or 404 (never 200).
      const tokenA = bridgeA.serverInfo({ harnessPath: harnessA })?.token ?? "";
      expect(tokenA.length > 0).toBe(true);
      const invalidRes = await fetch(
        `${openA.origin}/p/f1/n1?token=${encodeURIComponent(tokenA)}`,
        { redirect: "manual" },
      );
      expect(invalidRes.status === 403 || invalidRes.status === 404).toBe(true);
    } finally {
      await bridgeA?.dispose().catch(() => undefined);
      await bridgeB?.dispose().catch(() => undefined);
      await sharedBridge?.dispose().catch(() => undefined);
      await fallbackBridge?.dispose().catch(() => undefined);
      await adapter.cleanup().catch(() => undefined);
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 30_000);
});
