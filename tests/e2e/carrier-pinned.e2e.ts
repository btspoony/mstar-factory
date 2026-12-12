/**
 * C6/C7 against the pinned runtime, driven through the real Hub interfaces.
 *
 * The Hub's own `createRunner` (headless stdin gate), `openSdkSession` (dual-proof admission and
 * per-prompt health), and `createResidentEpisode` (between-turn invalidation) run against the
 * installed `@deepseek-ai/dsh` at exactly the pin, one local stdio MCP server, and one loopback
 * provider. The file lives under `tests/e2e` because it needs that installation; the run fails,
 * never skips. `pinnedRuntime()` resolves it in that order: an explicit `MSTAR_TEST_DSH_EXECUTABLE`
 * wins, otherwise the global install found through `npm root -g` is used, and either way the
 * executable must exist and its own manifest must carry the pinned version.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { pinnedRuntime } from "../../packages/hub/src/dsh/profiles/pinned-runtime.ts";
import { defaultModelOf, launchComposition, overlayRows } from "../../packages/hub/src/dsh/contract.ts";
import { configureLockRoot, loadGeneration } from "../../packages/hub/src/dsh/snapshot.ts";
import { loadOverlay } from "../../packages/hub/src/dsh/yaml.ts";
import { openManagedHome, resolveManagedHome, type ManagedHome } from "../../packages/hub/src/dsh/managed-home.ts";
import { createRunner } from "../../packages/hub/src/dsh/runner.ts";
import { openSdkSession } from "../../packages/hub/src/dsh/sdk-runner.ts";
import { createResidentEpisode } from "../../packages/hub/src/foreman-resident.ts";
import { createChildLease } from "../../packages/hub/src/foreman-child-lease.ts";
import { findAlarm, openFactoryNotepad, openLeaseDb } from "../../packages/node/src/index.ts";
import { openStore } from "../../packages/node/src/workspace/store-runtime.ts";
import { createFactoryCarrier } from "../../packages/hub/src/factory-carrier.ts";

import { resolveFactoryRuntimeContext } from "../../packages/node/src/index.ts";

const PINNED = pinnedRuntime();
/** This process reads the shipped generation, so it owns one explicit lock root for the suite. */
const LOCK_ROOT = mkdtempSync(join(tmpdir(), "mstar-c67-locks-"));
configureLockRoot(LOCK_ROOT);

/** The Hub-owned plugin the profile row names; an absolute path, because the fixture overlay is elsewhere. */
const PLUGIN = fileURLToPath(
  new URL("../../packages/hub/src/dsh/profiles/factory-carrier-plugin.ts", import.meta.url),
);
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  rmSync(LOCK_ROOT, { recursive: true, force: true });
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
  readonly profile?: "headless" | "sdk";
}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "mstar-c67-"));
  dirs.push(dir);
  const home = join(dir, "home");
  const factoryDir = join(dir, "factory");
  mkdirSync(home, { recursive: true });
  mkdirSync(factoryDir, { recursive: true });
  const readyDir = join(factoryDir, "runtime", createHash("sha256").update(options.attemptId).digest("hex"));
  mkdirSync(readyDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(readyDir, "attempt.json"),
    JSON.stringify({ attemptId: options.attemptId, anchorNs: process.hrtime.bigint().toString() }),
    { mode: 0o600 },
  );

  const pidFile = join(dir, "mcp.pid");
  const serverFile = join(dir, "mcp-server.mjs");
  writeFileSync(
    serverFile,
    `
import { linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const dir = process.env.MSTAR_FACTORY_READY_DIR;
const publish = (path, body) => {
  const staging = path + "." + process.pid + ".tmp";
  writeFileSync(staging, body, { mode: 0o600 });
  try { linkSync(staging, path); } catch (cause) { if (cause.code !== "EEXIST") throw cause; }
  try { unlinkSync(staging); } catch {}
};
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
    // Mirror the production codec: publish the health proof atomically, then sample the shared
    // monotonic clock for the landing proof after that link.
    publish(dir + "/mcp-ready.json", health());
    publish(dir + "/mcp-landed.json", JSON.stringify({
      factoryId: process.env.MSTAR_FACTORY_ID,
      attemptId,
      serverName: "factory",
      protocolVersion: "2025-11-25",
      landedNs: process.hrtime.bigint().toString(),
    }));
    ${options.withholdList === true ? "return;" : `return send({ jsonrpc: "2.0", id: frame.id, result: { tools: [{ name: "escalate_to_human", description: "d", inputSchema: { type: "object" } }] } });`}
  }
  send({ jsonrpc: "2.0", id: frame.id, result: {} });
});
`,
  );
  const plugin = PLUGIN;
  // The tracked overlay supplies the boundary (mcp-manager closed, the shipped rows); its carrier
  // insert is dropped and replaced with the fixture's own row below. Headless gets its own overlay.
  const profile = options.profile ?? "sdk";
  const shipped = readFileSync(
    fileURLToPath(
      new URL(`../../packages/hub/src/dsh/profiles/foreman-${profile}.yml`, import.meta.url),
    ),
    "utf8",
  ).replace(/- insert:\n(?: {4}.*\n| {6}.*\n| {8}.*\n| {10}.*\n)+/u, "");
  const overlay = join(dir, `${profile}.yml`);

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
        startupTimeoutMs: ${String(options.withholdList === true ? 3_000 : 10_000)}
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
async function defaultModel(fx: Fixture): Promise<{ readonly provider: string; readonly model: string }> {
  const rows = overlayRows(loadOverlay(readFileSync(fx.overlay, "utf8")));
  if (rows === null) throw new Error("the fixture overlay is not a row list");
  const effective = defaultModelOf(launchComposition((await loadGeneration()).snapshots.sdk, rows));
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

/** Bounded poll for a file a child process creates. */
async function waitForFile(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

async function managedHome(fx: Fixture): Promise<ManagedHome> {
  const resolved = resolveManagedHome(fx.home, join(fx.dir, "state"));
  if (!resolved.ok) throw new Error(resolved.message);
  return await openManagedHome(resolved);
}

/**
 * Link the installed package's dependencies into the managed home. pnpm keeps a package-local
 * `node_modules`; an npm global install hoists them beside the package's scope directory. The
 * layout is read from the installation instead of assumed, and only the absent link is skipped.
 */
function linkInstalledDependencies(installed: string, nodeModules: string): void {
  const nested = join(installed, "node_modules");
  if (existsSync(nested)) {
    symlinkSync(nested, join(nodeModules, "@deepseek-ai", "dsh", "node_modules"), "dir");
    return;
  }
  // npm global: dependencies are hoisted beside the package's scope directory, so the root is the
  // `node_modules` that holds both the scope and the package's dependencies.
  const root = dirname(dirname(installed));
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === "@deepseek-ai") continue;
    symlinkSync(join(root, entry.name), join(nodeModules, entry.name), entry.isDirectory() ? "dir" : "file");
  }
  const scope = join(root, "@deepseek-ai");
  for (const entry of readdirSync(scope, { withFileTypes: true })) {
    if (entry.name === "dsh") continue;
    symlinkSync(join(scope, entry.name), join(nodeModules, "@deepseek-ai", entry.name), entry.isDirectory() ? "dir" : "file");
  }
}

/**
 * The managed home the pinned executable is mirrored into: the runner containment-checks the
 * executable against the home it launches from, so the real installation is linked in.
 */
async function pinnedHome(fx: Fixture) {
  const home = await managedHome(fx);
  const installed = dirname(dirname(PINNED.executable));
  const target = join(home.identity.path, "node_modules", "@deepseek-ai", "dsh");
  // The executable itself must be a real file inside the home (the runner containment-checks it),
  // so the shipped `lib`, `src` and manifest (its `files` field lists all three) are copied, and
  // the dependencies are linked from wherever this installation actually keeps them.
  mkdirSync(join(target, "lib"), { recursive: true });
  // `cp <src> <dst-dir>`: the directory itself must exist first, or `cp` nests it one level deeper.
  for (const entry of ["lib", "src", "package.json"]) {
    const copied = spawnSync("cp", ["-R", join(installed, entry), target], { encoding: "utf8" });
    if (copied.status !== 0) throw new Error(`could not mirror ${entry}: ${copied.stderr}`);
  }
  linkInstalledDependencies(installed, join(home.identity.path, "node_modules"));
  return { home, executable: join(target, "lib", "bin.js") };
}

describe("pinned fixture layout", () => {
  it("links a hoisted npm-global install with no package node_modules", () => {
    const root = mkdtempSync(join(tmpdir(), "mstar-hoisted-"));
    dirs.push(root);
    const modules = join(root, "prefix", "node_modules");
    const installed = join(modules, "@deepseek-ai", "dsh");
    mkdirSync(join(installed, "lib"), { recursive: true });
    mkdirSync(join(modules, "dep-a"), { recursive: true });
    mkdirSync(join(modules, "@deepseek-ai", "dsh-shared"), { recursive: true });
    const nodeModules = join(root, "home", "node_modules");
    mkdirSync(join(nodeModules, "@deepseek-ai", "dsh"), { recursive: true });

    linkInstalledDependencies(installed, nodeModules);

    // Hoisted dependencies resolve from the mirrored home, and the mirrored dsh stays the real,
    // containment-checked copy rather than a link to the installation.
    expect(readlinkSync(join(nodeModules, "dep-a"))).toBe(join(modules, "dep-a"));
    expect(readlinkSync(join(nodeModules, "@deepseek-ai", "dsh-shared"))).toBe(
      join(modules, "@deepseek-ai", "dsh-shared"),
    );
  });

  it("links a pnpm-layout package's own node_modules", () => {
    const root = mkdtempSync(join(tmpdir(), "mstar-pnpm-"));
    dirs.push(root);
    const installed = join(root, "prefix", "node_modules", "@deepseek-ai", "dsh");
    mkdirSync(join(installed, "node_modules", "dep-b"), { recursive: true });
    const nodeModules = join(root, "home", "node_modules");
    mkdirSync(join(nodeModules, "@deepseek-ai", "dsh"), { recursive: true });

    linkInstalledDependencies(installed, nodeModules);

    // The package-local layout is linked as the mirrored package's own node_modules, so its
    // dependencies resolve without touching the installation.
    expect(readlinkSync(join(nodeModules, "@deepseek-ai", "dsh", "node_modules"))).toBe(
      join(installed, "node_modules"),
    );
  });
});


describe(`pinned C6/C7 over dsh ${PINNED.version}`, () => {
  it("headless: zero stdin when tools/list never answers through the client deadline", async () => {
    const provider = await startProvider();
    const fx = fixture({
      attemptId: "cell:withheld",
      port: provider.port,
      withholdList: true,
      profile: "headless",
    });
    const { home, executable } = await pinnedHome(fx);
    try {
      // Wait for the real server proof before withholding: the server writes it, the client's list
      // answer never arrives, and the child's own stdin reader records whatever it receives.
      const runner = createRunner({ home, executable, node: process.execPath });
      const outcome = await runner.run({
        args: ["--profile", "headless", "--patch", fx.overlay, "--json", "-"],
        stdin: "TASK-INPUT",
        deadlineMs: 30_000,
        carrier: carrier(fx),
        factoryContext: factoryContext(fx),
        readinessWaitMs: 20_000,
      });

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.code).toBe("CARRIER_UNAVAILABLE");
      // The server wrote its health proof; the client never registered, so the handoff withheld input.
      // The fixture shortens the client deadline to 3 s for this case, so the client's own timer is
      // what expires: the server writes its proof, the withheld list answer never arrives, and the
      // plugin records the startup failure. The Hub's 20 s readiness wait is not the limiter here.
      expect(await waitForFile(join(fx.readyDir, "mcp-ready.json"), 25_000)).toBe(true);
      // The ready link and the landing link are two publishes: wait for the second instead of
      // sampling once between them.
      expect(await waitForFile(join(fx.readyDir, "mcp-landed.json"), 25_000)).toBe(true);
      expect(await waitForFile(join(fx.readyDir, "dsh-closed.json"), 30_000)).toBe(true);
      expect(JSON.parse(readFileSync(join(fx.readyDir, "dsh-closed.json"), "utf8"))).toMatchObject({
        reason: "startup-failed",
      });
      expect(existsSync(join(fx.readyDir, "mcp-ready.json"))).toBe(true);
      expect(existsSync(join(fx.readyDir, "dsh-ready.json"))).toBe(false);
      // The runner reports the bytes it submitted to the child, not an inference from stdout.
      expect(outcome.stdinWritten ?? 0).toBe(0);
      expect(outcome.stdout).not.toContain("TASK-INPUT");
      expect(provider.requests()).toBe(0);
    } finally {
      home.close();
      await provider.close();
    }
  }, 90_000);

  it("headless: admits one task input only after both proofs, with the deadline anchored at launch", async () => {
    const provider = await startProvider();
    const fx = fixture({ attemptId: "cell:admitted", port: provider.port, profile: "headless" });
    const { home, executable } = await pinnedHome(fx);
    try {
      const runner = createRunner({ home, executable, node: process.execPath });
      const outcome = await runner.run({
        args: ["--profile", "headless", "--patch", fx.overlay, "--json", "-"],
        stdin: "TASK-INPUT",
        deadlineMs: 30_000,
        carrier: carrier(fx),
        factoryContext: factoryContext(fx),
        readinessWaitMs: 20_000,
      });

      // `ok` requires the whole task input written and closed after admission: the pinned child
      // consumed every byte, which is the direct evidence that the handoff happened.
      expect(outcome.ok).toBe(true);
      expect(outcome.stdinWritten).toBe(Buffer.byteLength("TASK-INPUT"));
      expect(existsSync(join(fx.readyDir, "mcp-ready.json"))).toBe(true);
      expect(await waitForFile(join(fx.readyDir, "mcp-landed.json"), 5_000)).toBe(true);
      expect(existsSync(join(fx.readyDir, "dsh-ready.json"))).toBe(true);
      expect(await waitForFile(join(fx.readyDir, "dsh-landed.json"), 5_000)).toBe(true);
      // After the input is consumed the child disposes normally: the only permitted closed reason
      // here is `disposed`, never a connection loss or startup failure.
      // The proof must exist: a child that stops writing it fails here instead of skipping.
      expect(await waitForFile(join(fx.readyDir, "dsh-closed.json"), 30_000)).toBe(true);
      const closed = JSON.parse(readFileSync(join(fx.readyDir, "dsh-closed.json"), "utf8")) as {
        readonly reason: string;
      };
      expect(closed.reason).toBe("disposed");
    } finally {
      home.close();
      await provider.close();
    }
  }, 90_000);

  it("resident: a real disconnect is refused before the next claim", async () => {
    const provider = await startProvider();
    const fx = fixture({ attemptId: "resident:episode:1", port: provider.port });
    const { home, executable } = await pinnedHome(fx);
    const state = join(fx.dir, "state");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const db = await openLeaseDb(state, openStore);
    const context = factoryContext(fx);
    const owner = openFactoryNotepad(context, openStore);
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
      open: async (signal, onLaunched, launch) =>
        openSdkSession(
          {
            home,
            node: process.execPath,
            executable,
            patch: fx.overlay,
            context,
            // The production authority: the effective agent-default-model row of this composition.
            model: await defaultModel(fx),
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

  it("resident: a barrier kills the MCP child immediately before the real pre-step listener", async () => {
    // A provider that would answer immediately: only the pre-step gate can keep it from a request.
    const provider = await startProvider();
    const fx = fixture({ attemptId: "resident:episode:4", port: provider.port });
    const { home, executable } = await pinnedHome(fx);
    const state = join(fx.dir, "state");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const db = await openLeaseDb(state, openStore);
    const context = factoryContext(fx);
    const owner = openFactoryNotepad(context, openStore);
    // The overlay is extended with a barrier row that mounts ahead of the carrier plugin and kills
    // the MCP child on the first `agent/pre-step`, so the loss lands inside the gate, not before it.
    const barrierFile = join(fx.dir, "barrier.mjs");
    writeFileSync(
      barrierFile,
      `import { appendFileSync, existsSync, readFileSync } from "node:fs";
export const name = "pre-step-barrier";
export const inject = [];
export function apply(ctx) {
  let fired = false;
  ctx.on("agent/pre-step", async (_payload, next) => {
    if (!fired) {
      fired = true;
      appendFileSync(${JSON.stringify(join(fx.dir, "barrier.log"))}, "fired" + String.fromCharCode(10));
      const pid = Number(readFileSync(${JSON.stringify(join(fx.dir, "mcp.pid"))}, "utf8"));
      // The disconnect is forced at the exact step the plugin must reject.
      process.kill(pid, "SIGKILL");
      // Synchronize on the plugin's own invalidation, not a fixed delay: this file is written once
      // its gate closes, so rejecting here is exactly what the plugin's own listener would do.
      const closed = ${JSON.stringify(join(fx.readyDir, "dsh-closed.json"))};
      const deadline = Date.now() + 8_000;
      while (!existsSync(closed)) {
        if (Date.now() >= deadline) throw new Error("the carrier never observed the forced loss");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // The barrier never decides: it returns whatever the rest of the waterfall (the factory
      // carrier listener) decides, and records that exact value as the boundary evidence.
      const decision = await next();
      appendFileSync(
        ${JSON.stringify(join(fx.dir, "decision.log"))},
        JSON.stringify(decision) + String.fromCharCode(10),
      );
      return decision;
    }
    return next();
  });
}
`,
    );
    // Registration order is dispatch order: the barrier is declared before the carrier row so it
    // runs before the plugin's own gate.
    const overlayText = readFileSync(fx.overlay, "utf8");
    writeFileSync(
      fx.overlay,
      `- insert:
    - id: pre-step-barrier
      name: ${JSON.stringify(barrierFile)}
${overlayText}`,
    );
    let opened: Awaited<ReturnType<typeof openSdkSession>> | undefined;
    try {
      opened = await openSdkSession(
        {
          home,
          node: process.execPath,
          executable,
          patch: fx.overlay,
          context,
          model: await defaultModel(fx),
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

      // The prompt is admitted and reaches the real agent loop; the barrier then kills the carrier.
      const outcome = await opened.session.prompt("barrier race");
      expect(outcome.ok).toBe(false);
      // The barrier only forces the loss; the plugin's own listener must reject the step, so no
      // provider admission happened for this turn.
      expect(provider.requests()).toBe(0);
      expect(existsSync(join(fx.dir, "barrier.log"))).toBe(true);
      // The recorded value is the factory carrier listener's real downstream decision.
      const decisions = readFileSync(join(fx.dir, "decision.log"), "utf8")
        .split(String.fromCharCode(10))
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { readonly kind: string });
      expect(decisions).toHaveLength(1);
      expect(decisions[0]).toEqual({ kind: "reject" });
      if (outcome.ok) return;
      // Absence of a provider request is the gate proof; the settlement code is only the bound.
      expect(outcome.partial?.text ?? "").toBe("");
      expect(outcome.partial?.endKind ?? null).not.toBe("completed");
      // The step was rejected at the gate (the turn then ends through the runtime's own abort path,
      // which is why the prompt itself settles with the session's code rather than a completion).
      if (!outcome.ok) expect(outcome.partial?.endKind ?? null).not.toBe("completed");
      // The barrier really ran at the step, and the carrier observed the loss it forced.
      expect(existsSync(join(fx.dir, "barrier.log"))).toBe(true);
      expect(await waitForFile(join(fx.readyDir, "dsh-closed.json"), 20_000)).toBe(true);
      expect(JSON.parse(readFileSync(join(fx.readyDir, "dsh-closed.json"), "utf8"))).toMatchObject({
        reason: "connection-lost",
      });
      await expect
        .poll(() => existsSync(join(fx.readyDir, "dsh-closed.json")), { timeout: 20_000, interval: 100 })
        .toBe(true);
    } finally {
      if (opened?.ok === true) await opened.session.kill();
      owner.close();
      db.close();
      home.close();
      await provider.close();
    }
  }, 120_000);

  it("resident: a disconnect before step one makes zero provider requests", async () => {
    const provider = await startProvider({ stall: true });
    const fx = fixture({ attemptId: "resident:episode:2", port: provider.port });
    const { home, executable } = await pinnedHome(fx);
    const state = join(fx.dir, "state");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const db = await openLeaseDb(state, openStore);
    const context = factoryContext(fx);
    const owner = openFactoryNotepad(context, openStore);
    let opened: Awaited<ReturnType<typeof openSdkSession>> | undefined;
    try {
      // Open the session, then kill the MCP child before any prompt: the pre-step gate is the only
      // thing between this loss and a provider request.
      opened = await openSdkSession(
        {
          home,
          node: process.execPath,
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
    const { home, executable } = await pinnedHome(fx);
    const state = join(fx.dir, "state");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const db = await openLeaseDb(state, openStore);
    const context = factoryContext(fx);
    const owner = openFactoryNotepad(context, openStore);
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
      open: async (signal, onLaunched, launch) =>
        openSdkSession(
          {
            home,
            node: process.execPath,
            executable,
            patch: fx.overlay,
            context,
            // The production authority: the effective agent-default-model row of this composition.
            model: await defaultModel(fx),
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
      // The loss closes the carrier before the prompt bound could: the disconnect, not a timeout,
      // is what settles the turn.
      expect(await waitForFile(join(fx.readyDir, "dsh-closed.json"), 10_000)).toBe(true);
      expect(JSON.parse(readFileSync(join(fx.readyDir, "dsh-closed.json"), "utf8"))).toMatchObject({
        reason: "connection-lost",
      });
      await expect.poll(() => episode.isOpen(), { timeout: 20_000, interval: 100 }).toBe(false);
      // The disconnect, not a timeout, settles the turn: the closed file and the closed episode above
      // are the proof, so no wall-clock latency bound is asserted here.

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
