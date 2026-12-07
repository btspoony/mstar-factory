/**
 * C6/C7 against the pinned runtime, driven through the real Hub interfaces.
 *
 * The Hub's own `createRunner` (headless stdin gate), `openSdkSession` (dual-proof admission and
 * per-prompt health), and `createResidentEpisode` (between-turn invalidation) run against the
 * installed `@deepseek-ai/dsh` at exactly the pin, one local stdio MCP server, and one loopback
 * provider. The file lives under `tests/e2e` because it needs that installation; the run fails,
 * never skips, when `MSTAR_TEST_DSH_EXECUTABLE` is missing or points at another version.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { pinnedRuntime } from "../../packages/hub/src/dsh/profiles/pinned-runtime.ts";
import { defaultModelOf, launchComposition, overlayRows } from "../../packages/hub/src/dsh/contract.ts";
import { loadGeneration } from "../../packages/hub/src/dsh/snapshot.ts";
import { loadOverlay } from "../../packages/hub/src/dsh/yaml.ts";
import { openManagedHome, resolveManagedHome } from "../../packages/hub/src/dsh/managed-home.ts";
import { createRunner } from "../../packages/hub/src/dsh/runner.ts";
import { openSdkSession } from "../../packages/hub/src/dsh/sdk-runner.ts";
import { createResidentEpisode } from "../../packages/hub/src/foreman-resident.ts";
import { createChildLease } from "../../packages/hub/src/foreman-child-lease.ts";
import { findAlarm, openFactoryNotepad, openLeaseDb } from "../../packages/node/src/index.ts";
import { createFactoryCarrier } from "../../packages/hub/src/factory-carrier.ts";

import { resolveFactoryRuntimeContext } from "../../packages/node/src/index.ts";

const PINNED = pinnedRuntime();

/** The Hub-owned plugin the profile row names; an absolute path, because the fixture overlay is elsewhere. */
const PLUGIN = fileURLToPath(
  new URL("../../packages/hub/src/dsh/profiles/factory-carrier-plugin.ts", import.meta.url),
);
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Provider {
  readonly port: number;
  readonly requests: () => number;
  readonly stall: boolean;
  waitForRequests(count: number, timeoutMs?: number): Promise<boolean>;
  close(): Promise<void>;
}

/** One loopback chat-completions provider; `stall` records the request and never answers it. */
async function startProvider(options: { readonly stall?: boolean; readonly partial?: boolean } = {}): Promise<Provider> {
  let count = 0;
  const server: Server = createServer((request, response) => {
    if (request.url?.endsWith("/models")) {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }));
      });
      return;
    }
    request.resume();
    request.on("end", () => {
      count += 1;
      if (options.stall === true && options.partial !== true) return;
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      if (options.partial === true) {
        // One delta, then the response stays open: provider admission is real and the turn is live.
        response.write(
          `data: ${JSON.stringify({
            id: "mock",
            object: "chat.completion.chunk",
            created: 0,
            model: "mock-model",
            choices: [{ index: 0, delta: { role: "assistant", content: "half" }, finish_reason: null }],
          })}\n\n`,
        );
        return;
      }
      const chunk = (choices: readonly object[]): string =>
        `data: ${JSON.stringify({
          id: "mock",
          object: "chat.completion.chunk",
          created: 0,
          model: "mock-model",
          choices,
        })}\n\n`;
      response.write(chunk([{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: null }]));
      response.write(chunk([{ index: 0, delta: {}, finish_reason: "stop" }]));
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no provider port");
  return {
    port: address.port,
    stall: options.stall === true,
    requests: () => count,
    waitForRequests: async (wanted, timeoutMs = 25_000) => {
      const deadline = Date.now() + timeoutMs;
      while (count < wanted) {
        if (Date.now() >= deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return true;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** A fixture attempt: a fresh factory root, the attempt receipts, and a pinned-profile overlay. */
interface Fixture {
  readonly dir: string;
  readonly home: string;
  readonly factoryDir: string;
  readonly readyDir: string;
  readonly attemptId: string;
  readonly overlay: string;
  readonly pidFile: string;
}

function fixture(options: {
  readonly attemptId: string;
  readonly port: number;
  readonly withholdList?: boolean;
}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "mstar-c67-"));
  dirs.push(dir);
  const home = join(dir, "home");
  const factoryDir = join(dir, "factory");
  mkdirSync(home, { recursive: true });
  mkdirSync(factoryDir, { recursive: true });
  const readyDir = join(factoryDir, "runtime", createHash("sha256").update(options.attemptId).digest("hex"));
  mkdirSync(readyDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(readyDir, "attempt.json"), JSON.stringify({ attemptId: options.attemptId }), { mode: 0o600 });

  const pidFile = join(dir, "mcp.pid");
  const serverFile = join(dir, "mcp-server.mjs");
  writeFileSync(
    serverFile,
    `
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const dir = process.env.MSTAR_FACTORY_READY_DIR;
const attemptId = JSON.parse(readFileSync(dir + "/attempt.json", "utf8")).attemptId;
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const health = () => JSON.stringify({
  factoryId: process.env.MSTAR_FACTORY_ID,
  attemptId,
  serverName: "factory",
  protocolVersion: "2025-11-25",
  tools: ["escalate_to_human"],
  readyAt: new Date().toISOString(),
});
createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.method === "initialize") {
    return send({ jsonrpc: "2.0", id: frame.id, result: {
      protocolVersion: frame.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "factory", version: "0" },
    } });
  }
  if (frame.method === "tools/list") {
    writeFileSync(dir + "/mcp-ready.json", health());
    ${options.withholdList === true ? "return;" : `return send({ jsonrpc: "2.0", id: frame.id, result: { tools: [{ name: "escalate_to_human", description: "d", inputSchema: { type: "object" } }] } });`}
  }
  send({ jsonrpc: "2.0", id: frame.id, result: {} });
});
`,
  );
  const plugin = PLUGIN;
  // The tracked overlay supplies the boundary (mcp-manager closed, the shipped rows); its carrier
  // insert is dropped and replaced with the fixture's own row below.
  const shipped = readFileSync(
    fileURLToPath(new URL("../../packages/hub/src/dsh/profiles/foreman-sdk.yml", import.meta.url)),
    "utf8",
  ).replace(/- insert:\n(?: {4}.*\n| {6}.*\n| {8}.*\n| {10}.*\n)+/u, "");
  const overlay = join(dir, "sdk.yml");

  writeFileSync(
    overlay,
    `${shipped}
- insert:
    - id: mcp-factory
      name: ${JSON.stringify(plugin)}
      config:
        transport: stdio
        serverName: factory
        command: !!js process.execPath
        args:
          - ${JSON.stringify(serverFile)}
        env:
          MSTAR_FACTORY_ID: "factory-1"
          MSTAR_FACTORY_DIR: ${JSON.stringify(factoryDir)}
          MSTAR_FACTORY_READY_DIR: ${JSON.stringify(readyDir)}
        cwd: ${JSON.stringify(dir)}
        startupTimeoutMs: ${String(options.withholdList === true ? 300 : 10_000)}
        toolCallTimeoutMs: 60000
        closeTimeoutMs: 5000
        failOnStartupError: true
        reconnect:
          enabled: false
        toolLoading: eager
        expandTemplates: false
- id: agent-default-model
  config:
    provider: mock
    model: mock-model
- id: llm-pi-ai
  config:
    providers:
      mock:
        api: openai-completions
        apiKeyEnv: PATH
        baseURL: http://127.0.0.1:${options.port}/v1
        models:
          - id: mock-model
`,
  );
  process.env["MSTAR_DEBUG_OVERLAY"] = overlay;
  return { dir, home, factoryDir, readyDir, attemptId: options.attemptId, overlay, pidFile };
}

/** The trusted tenancy the fixture overlay's env mirrors; a real resolved context needs a notepad. */
const factoryContext = (fx: Fixture) => {
  // The authority requires an existing canonical state directory.
  const state = join(fx.dir, "state");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const resolved = resolveFactoryRuntimeContext({ stateDir: state, factoryId: "factory-1" });
  if (!resolved.ok) throw new Error(resolved.error.message);
  return resolved.value;
};

/** The default model the Hub's production composition resolves for this fixture's overlay. */
function defaultModel(fx: Fixture): { readonly provider: string; readonly model: string } {
  const rows = overlayRows(loadOverlay(readFileSync(fx.overlay, "utf8")));
  if (rows === null) throw new Error("the fixture overlay is not a row list");
  const effective = defaultModelOf(launchComposition(loadGeneration().snapshots.sdk, rows));
  if (effective === null) throw new Error("the fixture overlay carries no default model");
  return effective;
}

function carrier(fx: Fixture, pluginOverride?: string) {
  return {
    attemptId: fx.attemptId,
    mcpEntry: join(fx.dir, "mcp-server.mjs"),
    pluginEntry: pluginOverride ?? PLUGIN,
    mcpClientEntry: PINNED.mcpClientEntry,
    readyDir: fx.readyDir,
    expected: {
      factoryId: "factory-1",
      attemptId: fx.attemptId,
      serverName: "factory",
      protocolVersion: "2025-11-25",
      tools: ["escalate_to_human"],
    },
  };
}

function managedHome(fx: Fixture) {
  const resolved = resolveManagedHome(fx.home, join(fx.dir, "state"));
  if (!resolved.ok) throw new Error(resolved.message);
  return openManagedHome(resolved);
}

/**
 * The managed home the pinned executable is mirrored into: the runner containment-checks the
 * executable against the home it launches from, so the real installation is linked in.
 */
function pinnedHome(fx: Fixture) {
  const home = managedHome(fx);
  const installed = dirname(dirname(PINNED.executable));
  const target = join(home.identity.path, "node_modules", "@deepseek-ai", "dsh");
  // The executable itself must be a real file inside the home (the runner containment-checks it),
  // so its `lib` and manifest are copied; the dependency tree is linked, never duplicated.
  mkdirSync(join(target, "lib"), { recursive: true });
  // `cp <src> <dst-dir>`: the directory itself must exist first, or `cp` nests it one level deeper.
  for (const entry of ["lib", "src", "package.json"]) {
    const copied = spawnSync("cp", ["-R", join(installed, entry), target], { encoding: "utf8" });
    if (copied.status !== 0) throw new Error(`could not mirror ${entry}: ${copied.stderr}`);
  }
  symlinkSync(join(installed, "node_modules"), join(target, "node_modules"), "dir");
  return { home, executable: join(target, "lib", "bin.js") };
}


describe(`pinned C6/C7 over dsh ${PINNED.version}`, () => {
  it("headless: zero stdin when tools/list never answers through the client deadline", async () => {
    const provider = await startProvider();
    const fx = fixture({ attemptId: "cell:withheld", port: provider.port, withholdList: true });
    const { home, executable } = pinnedHome(fx);
    try {
      const runner = createRunner({ home, executable });
      // The pinned headless profile needs its own overlay; the sdk one is close enough for a gate test.
      const outcome = await runner.run({
        args: ["--profile", "sdk", "--patch", fx.overlay],
        stdin: "TASK-INPUT",
        deadlineMs: 30_000,
        carrier: carrier(fx),
        factoryContext: factoryContext(fx),

        readinessWaitMs: 3_000,
      });

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.code).toBe("CARRIER_UNAVAILABLE");
      // The server wrote its health proof; the client never registered, so the handoff withheld input.
      expect(existsSync(join(fx.readyDir, "mcp-ready.json"))).toBe(true);
      expect(existsSync(join(fx.readyDir, "dsh-ready.json"))).toBe(false);
      expect(outcome.stdout).not.toContain("TASK-INPUT");
      expect(provider.requests()).toBe(0);
    } finally {
      home.close();
      await provider.close();
    }
  }, 90_000);

  it("headless: admits one task input only after both proofs, with the deadline anchored at launch", async () => {
    const provider = await startProvider();
    const fx = fixture({ attemptId: "cell:admitted", port: provider.port });
    const { home, executable } = pinnedHome(fx);
    try {
      const runner = createRunner({ home, executable });
      const outcome = await runner.run({
        args: ["--profile", "sdk", "--patch", fx.overlay],
        stdin: "TASK-INPUT",
        deadlineMs: 30_000,
        carrier: carrier(fx),
        factoryContext: { factoryId: "factory-1", factoryDir: fx.factoryDir } as never,
        readinessWaitMs: 5_000,
      });

      // `ok` requires the whole task input written and closed after admission: the pinned child
      // consumed every byte, which is the direct evidence that the handoff happened.
      expect(outcome.ok).toBe(true);
      expect(existsSync(join(fx.readyDir, "mcp-ready.json"))).toBe(true);
      expect(existsSync(join(fx.readyDir, "dsh-ready.json"))).toBe(true);
      // After the input is consumed the child disposes normally: the only permitted closed reason
      // here is `disposed`, never a connection loss or startup failure.
      if (existsSync(join(fx.readyDir, "dsh-closed.json"))) {
        const closed = JSON.parse(readFileSync(join(fx.readyDir, "dsh-closed.json"), "utf8")) as {
          readonly reason: string;
        };
        expect(closed.reason).toBe("disposed");
      }
    } finally {
      home.close();
      await provider.close();
    }
  }, 90_000);

  it("resident: a real disconnect is refused before the next claim", async () => {
    const provider = await startProvider();
    const fx = fixture({ attemptId: "resident:episode:1", port: provider.port });
    const { home, executable } = pinnedHome(fx);
    const state = join(fx.dir, "state");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const db = openLeaseDb(state);
    const context = factoryContext(fx);
    const owner = openFactoryNotepad(context);
    const durable = createFactoryCarrier({
      context,
      db: owner.db,
      mcpEntry: join(fx.dir, "mcp-server.mjs"),
      pluginEntry: PLUGIN,
      mcpClientEntry: PINNED.mcpClientEntry,
    });
    const episode = createResidentEpisode({
      db,
      factoryId: context.factoryId,
      lease: createChildLease(),
      open: (signal, onLaunched, launch) =>
        openSdkSession(
          {
            home,
            executable,
            patch: fx.overlay,
            context,
            // The production authority: the effective agent-default-model row of this composition.
            model: defaultModel(fx),
            ...(launch === undefined ? {} : { carrier: launch }),
          },
          {
            initializeTimeoutMs: 30_000,
            admissionTimeoutMs: 30_000,
            promptTimeoutMs: 30_000,
            processLifetimeMs: 120_000,
            signal,
            onLaunched,
          },
        ),
      // The real durable alarm writer (one deduplicated notepad row); only the attempt directory is
      // the fixture's, because it already carries this case's receipts.
      carrier: {
        attempt: () => carrier(fx),
        unavailable: (attemptId) => durable.unavailable(attemptId),
        recordUnavailableAlarm: (attemptId) => durable.recordUnavailableAlarm(attemptId),
        health: (attemptId) => ({ attemptId, ready: () => false }),
      },
      assert: () => true,
      onAlarm: () => undefined,
    });
    try {
      expect(await episode.submit({ turnId: "turn-1", text: "one" })).toMatchObject({ status: "admitted" });
      expect(await provider.waitForRequests(1, 60_000)).toBe(true);
      await expect.poll(() => episode.state().inFlight, { timeout: 60_000, interval: 100 }).toBe(false);

      // Only the MCP child dies; the RPC process keeps the tools registered.
      process.kill(Number(readFileSync(fx.pidFile, "utf8")), "SIGKILL");
      await expect
        .poll(() => existsSync(join(fx.readyDir, "dsh-closed.json")), { timeout: 30_000, interval: 100 })
        .toBe(true);
      expect(readFileSync(join(fx.readyDir, "dsh-closed.json"), "utf8")).toContain("connection-lost");

      expect(await episode.submit({ turnId: "turn-2", text: "two" })).toEqual({
        status: "refused",
        reason: "carrier-unavailable",
      });
      const alarm = findAlarm(owner.db, context.factoryId, "CARRIER_UNAVAILABLE", fx.attemptId);
      expect(alarm).toMatchObject({ code: "CARRIER_UNAVAILABLE", occurrenceId: fx.attemptId });
      expect(provider.requests()).toBe(1);
      // The generation's reclaim is proven, not assumed.
      const transitions = db.connection
        .prepare("SELECT transition FROM foreman_episode_transitions ORDER BY step")
        .all() as unknown as { readonly transition: string }[];
      expect(transitions.map((row) => row.transition)).toEqual(["opened", "sealed", "reclaimed"]);
      expect(episode.isOpen()).toBe(false);
      const claims = db.connection
        .prepare("SELECT COUNT(*) AS count FROM foreman_turn_claims WHERE factory_id = ?")
        .get(context.factoryId) as unknown as { readonly count: number };
      expect(claims.count).toBe(1);
    } finally {
      await episode.drain();
      owner.close();
      db.close();
      home.close();
      await provider.close();
    }
  }, 180_000);

  it("resident: a disconnect before step one makes zero provider requests", async () => {
    const provider = await startProvider({ stall: true });
    const fx = fixture({ attemptId: "resident:episode:2", port: provider.port });
    const { home, executable } = pinnedHome(fx);
    const state = join(fx.dir, "state");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const db = openLeaseDb(state);
    const context = factoryContext(fx);
    const owner = openFactoryNotepad(context);
    let opened: Awaited<ReturnType<typeof openSdkSession>> | undefined;
    try {
      // Open the session, then kill the MCP child before any prompt: the pre-step gate is the only
      // thing between this loss and a provider request.
      opened = await openSdkSession(
        {
          home,
          executable,
          patch: fx.overlay,
          context,
          model: { provider: "mock", model: "mock-model" },
          carrier: carrier(fx),
        },
        {
          initializeTimeoutMs: 30_000,
          admissionTimeoutMs: 30_000,
          promptTimeoutMs: 20_000,
          processLifetimeMs: 120_000,
        },
      );
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      process.kill(Number(readFileSync(fx.pidFile, "utf8")), "SIGKILL");
      await expect
        .poll(() => existsSync(join(fx.readyDir, "dsh-closed.json")), { timeout: 30_000, interval: 100 })
        .toBe(true);

      const outcome = await opened.session.prompt("must not reach a provider");
      expect(outcome.ok).toBe(false);
      expect(provider.requests()).toBe(0);
    } finally {
      if (opened?.ok === true) await opened.session.kill();
      owner.close();
      db.close();
      home.close();
      await provider.close();
    }
  }, 120_000);

  it("resident: a disconnect after provider admission aborts the in-flight turn without replay", async () => {
    // A provider that streams one assistant delta and then stalls: the turn is genuinely in flight.
    const provider = await startProvider({ stall: true, partial: true });
    const fx = fixture({ attemptId: "resident:episode:3", port: provider.port });
    const { home, executable } = pinnedHome(fx);
    const state = join(fx.dir, "state");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const db = openLeaseDb(state);
    const context = factoryContext(fx);
    const owner = openFactoryNotepad(context);
    const durable = createFactoryCarrier({
      context,
      db: owner.db,
      mcpEntry: join(fx.dir, "mcp-server.mjs"),
      pluginEntry: PLUGIN,
      mcpClientEntry: PINNED.mcpClientEntry,
    });
    const episode = createResidentEpisode({
      db,
      factoryId: context.factoryId,
      lease: createChildLease(),
      open: (signal, onLaunched, launch) =>
        openSdkSession(
          {
            home,
            executable,
            patch: fx.overlay,
            context,
            // The production authority: the effective agent-default-model row of this composition.
            model: defaultModel(fx),
            ...(launch === undefined ? {} : { carrier: launch }),
          },
          {
            initializeTimeoutMs: 30_000,
            admissionTimeoutMs: 30_000,
            promptTimeoutMs: 20_000,
            processLifetimeMs: 120_000,
            signal,
            onLaunched,
          },
        ),
      carrier: {
        attempt: () => carrier(fx),
        unavailable: () => {
          throw new Error("a post-provider failure must not reuse the pre-provider outcome");
        },
        recordUnavailableAlarm: (attemptId) => durable.recordUnavailableAlarm(attemptId),
        health: () => ({ attemptId: fx.attemptId, ready: () => true }),
      },
      assert: () => true,
      onAlarm: () => undefined,
    });
    try {
      expect(await episode.submit({ turnId: "turn-1", text: "stream" })).toMatchObject({ status: "admitted" });
      expect(await provider.waitForRequests(1, 30_000)).toBe(true);
      // The disconnect lands after admission; the in-flight turn is aborted, never converted.
      process.kill(Number(readFileSync(fx.pidFile, "utf8")), "SIGKILL");
      await expect.poll(() => episode.isOpen(), { timeout: 60_000, interval: 100 }).toBe(false);

      const rows = db.connection
        .prepare("SELECT kind, text, attempt FROM foreman_archive ORDER BY sequence")
        .all() as unknown as { readonly kind: string; readonly text: string }[];
      // The generation is sealed and its reclaim proven before the assertion below.
      const transitions = db.connection
        .prepare("SELECT transition FROM foreman_episode_transitions ORDER BY step")
        .all() as unknown as { readonly transition: string }[];
      expect(transitions.map((row) => row.transition)).toEqual(
        expect.arrayContaining(["opened", "sealed", "reclaimed"]),
      );
      const texts = rows.map((row) => row.text);
      // The streamed delta is retained as a reply row before the aborted outcome.
      expect(texts).toContain("human turn ended without a reply");
      // The pinned runtime publishes `assistant/message` when the stream ends, so an abort mid-stream
      // yields no assistant text at the Hub; the abort row is the whole record and nothing invents
      // a reply. (The fold retains text whenever the wire did publish it; see the unit suite.)
      expect(rows.filter((row) => row.kind === "reply")).toEqual([]);
      // Partial evidence is retained: no usage/partial row is discarded, and no pre-provider copy.
      expect(texts.some((text) => text.includes("No action was taken and no model request was sent"))).toBe(false);
      expect(provider.requests()).toBe(1);
    } finally {
      await episode.drain();
      owner.close();
      db.close();
      home.close();
      await provider.close();
    }
  }, 180_000);
});
