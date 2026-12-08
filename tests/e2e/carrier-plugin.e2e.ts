/**
 * The carrier plugin against the real pinned runtime: the installed dsh 0.2.3-alpha.3 executable,
 * a local stdio MCP server, and a loopback provider. No live provider, account, device, or cloud
 * service is involved; the whole composition is local child processes.
 *
 * The four scenarios are the ones a fake host cannot prove: the pinned Loader's registration, the
 * pinned client's startup deadline, its post-disconnect registry behaviour, and dsh's own
 * `agent/pre-step` dispatch before a provider request. It lives under `tests/e2e` because it needs
 * the installed runtime, so no package's `pnpm test` picks it up; the run fails, never skips.
 * `pinnedRuntime()` resolves it in that order: an explicit `MSTAR_TEST_DSH_EXECUTABLE` wins,
 * otherwise the global install found through `npm root -g` is used, and either way the executable
 * must exist and its own manifest must carry the pinned version.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { DSH_PIN } from "../../packages/hub/src/dsh/pin.ts";
import { pinnedRuntime } from "../../packages/hub/src/dsh/profiles/pinned-runtime.ts";
import { MCP_PROTOCOL_VERSION, MCP_TOOL_NAME } from "../../packages/hub/src/factory-mcp/receipts.ts";

const PINNED = pinnedRuntime();

const dirs: string[] = [];
const children: ChildProcess[] = [];

afterAll(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * Split YAML lines into one block per `- ` item at `indent`. A blank or comment run before an item
 * travels with that item, so removing a block removes its prose too.
 */
function yamlItems(lines: readonly string[], indent: number): string[][] {
  const prefix = `${" ".repeat(indent)}- `;
  const blocks: string[][] = [];
  for (const line of lines) {
    if (line.startsWith(prefix) || blocks.length === 0) blocks.push([line]);
    else blocks[blocks.length - 1]!.push(line);
  }
  for (let index = 0; index < blocks.length - 1; index += 1) {
    const block = blocks[index]!;
    let cut = block.length;
    while (cut > 0 && /^\s*(?:#.*)?$/u.test(block[cut - 1]!)) cut -= 1;
    blocks[index + 1]!.unshift(...block.splice(cut));
  }
  return blocks.filter((block) => block.some((line) => line.trim() !== ""));
}

/**
 * Remove rows by identity from a profile overlay: a top-level `- id: <wanted>` row, and a row
 * nested under `- insert:` (the block is dropped with it when it empties). Row order and unrelated
 * rows are untouched, so the stripped overlay is the shipped profile minus exactly those rows.
 */
function stripRows(yaml: string, ids: readonly string[]): string {
  const wanted = new Set(ids);
  const kept: string[][] = [];
  for (const block of yamlItems(yaml.split("\n"), 0)) {
    const head = block.findIndex((line) => line.startsWith("- "));
    const headLine = head === -1 ? "" : block[head]!;
    const topId = /^- id: (\S+)$/u.exec(headLine);
    if (topId !== null) {
      if (!wanted.has(topId[1]!)) kept.push(block);
      continue;
    }
    if (headLine !== "- insert:") {
      kept.push(block);
      continue;
    }
    const nested = yamlItems(block.slice(head + 1), 4).filter((sub) => {
      // A blank or comment run detached from the previous row lands on this one, so the id can sit
      // below it; match the item heading, never the block's first line.
      const subHead = sub.findIndex((line) => line.startsWith("    - "));
      const subId = /^\s*- id: (\S+)$/u.exec(subHead === -1 ? "" : sub[subHead]!);
      return subId === null || !wanted.has(subId[1]!);
    });
    if (nested.length > 0) kept.push([...block.slice(0, head + 1), ...nested.flat()]);
  }
  return kept.map((block) => block.join("\n")).join("\n");
}

/** The MCP client package root inside the same installation as the executable. */
function clientEntry(): string {
  return PINNED.mcpClientEntry;
}

interface Provider {
  readonly port: number;
  readonly requests: () => number;
  close(): Promise<void>;
}

/** A loopback chat-completions provider: the one network peer of a pinned turn. */
async function startProvider(options: { readonly stall?: boolean } = {}): Promise<Provider> {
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
      if (options.stall === true) return;
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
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
    requests: () => count,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** An MCP server that answers initialize and, on demand, withholds or answers `tools/list`. */
function writeMcpServer(dir: string, options: { readonly withholdList?: boolean }): { file: string; pidFile: string } {
  const file = join(dir, "mcp-server.mjs");
  const pidFile = join(dir, "mcp.pid");
  writeFileSync(
    file,
    `
import { createInterface } from "node:readline";
import { linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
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
    publish(dir + "/mcp-ready.json", JSON.stringify({
      factoryId: process.env.MSTAR_FACTORY_ID,
      attemptId,
      serverName: "factory",
      protocolVersion: ${JSON.stringify(MCP_PROTOCOL_VERSION)},
      tools: [${JSON.stringify(MCP_TOOL_NAME)}],
      readyAt: new Date().toISOString(),
    }));
    publish(dir + "/mcp-landed.json", JSON.stringify({
      factoryId: process.env.MSTAR_FACTORY_ID,
      attemptId,
      serverName: "factory",
      protocolVersion: ${JSON.stringify(MCP_PROTOCOL_VERSION)},
      landedNs: process.hrtime.bigint().toString(),
    }));
    if (${options.withholdList === true ? "true" : "false"}) return;
    return send({ jsonrpc: "2.0", id: frame.id, result: { tools: [{ name: ${JSON.stringify(MCP_TOOL_NAME)}, description: "d", inputSchema: { type: "object" } }] } });
  }
  send({ jsonrpc: "2.0", id: frame.id, result: {} });
});
`,
  );
  return { file, pidFile };
}

interface Rig {
  readonly dir: string;
  readonly readyDir: string;
  readonly attemptId: string;
  readonly provider: Provider;
  readonly child: ChildProcess;
  readonly stderr: () => string;
  readonly promptFrames: () => number;
  readonly turnsStarted: () => number;
  request(method: string, params: unknown, timeoutMs?: number): Promise<Record<string, unknown>>;
  waitFor(predicate: () => boolean, timeoutMs?: number): Promise<boolean>;
  /** The pre-step barrier's fired marker and the factory listener's recorded decision. */
  readonly barrierLog: string;
  readonly decisionLog: string;
}

/** A runtime `turn/start` notification: the runtime admitted a turn. */
function isTurnStart(frame: Record<string, unknown>): boolean {
  if (frame["method"] !== "session.event") return false;
  const params = frame["params"];
  if (typeof params !== "object" || params === null || !("event" in params)) return false;
  const event = params.event;
  return typeof event === "object" && event !== null && "type" in event && event.type === "turn/start";
}

/** Launch the pinned sdk profile with the factory row, a mock LLM, and this attempt's receipts. */
async function startRig(options: {
  readonly withholdList?: boolean;
  readonly stallProvider?: boolean;
  readonly ackClientProof?: boolean;
  readonly barrier?: boolean;
} = {}): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), "mstar-pinned-carrier-"));
  dirs.push(dir);
  const home = join(dir, "home");
  const factoryDir = join(dir, "factory");
  mkdirSync(home, { recursive: true });
  mkdirSync(factoryDir, { recursive: true });
  const attemptId = "resident:episode:1";
  const readyDir = join(factoryDir, "runtime", createHash("sha256").update(attemptId).digest("hex"));
  mkdirSync(readyDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(readyDir, "attempt.json"),
    JSON.stringify({ attemptId, anchorNs: process.hrtime.bigint().toString() }),
    { mode: 0o600 },
  );

  const server = writeMcpServer(dir, { withholdList: options.withholdList === true });
  const provider = await startProvider(options.stallProvider === true ? { stall: true } : {});
  // The barrier mounts ahead of the carrier row and forces the loss inside the real pre-step
  // listener: it kills the MCP child, waits for the plugin's own invalidation, then hands the step
  // to the rest of the waterfall and records the factory listener's exact decision.
  const barrierFile = join(dir, "barrier.mjs");
  const barrierLog = join(dir, "barrier.log");
  const decisionLog = join(dir, "decision.log");
  if (options.barrier === true) {
    writeFileSync(
      barrierFile,
      `import { appendFileSync, existsSync, readFileSync } from "node:fs";
export const name = "pre-step-barrier";
export const inject = [];
export function apply(ctx) {
  let fired = false;
  ctx.on("agent/pre-step", async (_payload, next) => {
    if (fired) return next();
    fired = true;
    appendFileSync(${JSON.stringify(barrierLog)}, "fired" + String.fromCharCode(10));
    const pid = Number(readFileSync(${JSON.stringify(server.pidFile)}, "utf8"));
    process.kill(pid, "SIGKILL");
    const closed = ${JSON.stringify(join(readyDir, "dsh-closed.json"))};
    const deadline = Date.now() + 8_000;
    while (!existsSync(closed)) {
      if (Date.now() >= deadline) throw new Error("the carrier never observed the forced loss");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const decision = await next();
    appendFileSync(${JSON.stringify(decisionLog)}, JSON.stringify(decision) + String.fromCharCode(10));
    return decision;
  });
}
`,
    );
  }
  // The overlay restates the factory row (with a short client deadline for the withheld case) and
  // adds the loopback model route; the plugin file is the one the Hub ships.
  const overlay = join(dir, "sdk-overlay.yml");
  const base = readFileSync(
    fileURLToPath(new URL("../../packages/hub/src/dsh/profiles/foreman-sdk.yml", import.meta.url)),
    "utf8",
  );
  // The overlay lives in a temp dir, so the plugin is named absolutely (production names it
  // relatively because it ships beside the real overlay).
  const plugin = fileURLToPath(
    new URL("../../packages/hub/src/dsh/profiles/factory-carrier-plugin.ts", import.meta.url),
  );
  const factoryRow = `
- insert:
    - id: mcp-factory
      name: ${JSON.stringify(plugin)}
      config:
        transport: stdio
        serverName: factory
        command: !!js process.execPath
        args:
          - ${JSON.stringify(server.file)}
        env:
          MSTAR_FACTORY_ID: ${JSON.stringify("factory-1")}
          MSTAR_FACTORY_DIR: ${JSON.stringify(factoryDir)}
          MSTAR_FACTORY_READY_DIR: ${JSON.stringify(readyDir)}
        cwd: ${JSON.stringify(dir)}
        startupTimeoutMs: ${options.withholdList === true ? 300 : 10_000}
        toolCallTimeoutMs: 60000
        closeTimeoutMs: 5000
        failOnStartupError: true
        reconnect:
          enabled: false
        toolLoading: eager
        expandTemplates: false
- id: llm-pi-ai
  config:
    providers:
      mock:
        api: openai-completions
        apiKeyEnv: PATH
        baseURL: http://127.0.0.1:${provider.port}/v1
        models:
          - id: mock-model
`;
  // Drop the shipped carrier rows by identity: the overlay inserts its own `mcp-factory` row for
  // the local server, and the readiness wait comes from the receipt gate, not `startupWaitMs`.
  const barrierRow =
    options.barrier === true
      ? `- insert:
    - id: pre-step-barrier
      name: ${JSON.stringify(barrierFile)}
`
      : "";
  const overlayText = `${barrierRow}${stripRows(base, ["mcp-factory", "sdk-jsonrpc-server"])}\n${factoryRow}`;
  expect(overlayText.match(/^\s*- id: mcp-factory$/gmu) ?? []).toHaveLength(1);
  writeFileSync(overlay, overlayText);

  // The child's stdin transport boundary: every writer crosses this stream before the child pipe,
  // so the prompt count observes the frames actually sent rather than the helper's accounting.
  const child = spawn(process.execPath, [PINNED.executable, "--profile", "sdk", "--patch", overlay], {
    cwd: dir,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: home,
      DSH_HOME: home,
      DSH_TELEMETRY_DISABLED: "1",
      MSTAR_FACTORY_READY_DIR: readyDir,
      MSTAR_FACTORY_ID: "factory-1",
      MSTAR_FACTORY_DSH_MCP_CLIENT_ENTRY: clientEntry(),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const stdin = new PassThrough();
  stdin.pipe(child.stdin!);
  let promptFrames = 0;
  let turnsStarted = 0;
  createInterface({ input: stdin }).on("line", (line) => {
    try {
      if ((JSON.parse(line) as { method?: unknown }).method === "session/prompt") promptFrames += 1;
    } catch {
      // A non-JSON write never reaches the child as a prompt frame.
    }
  });
  const framer = new PassThrough();
  child.stdout?.on("data", (chunk: Buffer) => framer.write(chunk));
  const stderr: string[] = [];
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString("utf8")));

  const pending = new Map<number, (frame: Record<string, unknown>) => void>();
  let nextId = 1;
  createInterface({ input: framer }).on("line", (line) => {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = frame["id"];
    if (isTurnStart(frame)) turnsStarted += 1;
    if (typeof id !== "number") return;
    pending.get(id)?.(frame);
  });

  return {
    dir,
    readyDir,
    attemptId,
    provider,
    child,
    stderr: () => stderr.join(""),
    promptFrames: () => promptFrames,
    turnsStarted: () => turnsStarted,
    barrierLog,
    decisionLog,
    request: (method, params, timeoutMs = 10_000) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
        pending.set(id, (frame) => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(frame);
        });
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      }),
    waitFor: async (predicate, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() >= deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return true;
    },
  };
}

describe(`factory carrier over pinned dsh ${DSH_PIN.version}`, () => {
  it("withholds admission when tools/list never answers through the client deadline", async () => {
    const rig = await startRig({ withholdList: true });
    try {
      // The server wrote its health proof; the client never registered, so no acknowledgement.
      expect(await rig.waitFor(() => existsSync(join(rig.readyDir, "mcp-ready.json")), 10_000)).toBe(true);
      expect(await rig.waitFor(() => existsSync(join(rig.readyDir, "dsh-closed.json")), 15_000)).toBe(true);
      expect(existsSync(join(rig.readyDir, "dsh-ready.json"))).toBe(false);
      expect(JSON.parse(readFileSync(join(rig.readyDir, "dsh-closed.json"), "utf8"))).toMatchObject({
        reason: "startup-failed",
      });
      expect(rig.provider.requests()).toBe(0);
    } finally {
      await rig.provider.close();
    }
  }, 60_000);

  it("acknowledges the exact registration and answers one turn", async () => {
    const rig = await startRig();
    try {
      expect(await rig.waitFor(() => existsSync(join(rig.readyDir, "dsh-ready.json")), 20_000)).toBe(true);
      const init = await rig.request("initialize", { cwd: rig.dir, provider: "mock", model: "mock-model" });
      expect(init["result"]).toBeDefined();
      const prompted = rig.request(
        "session/prompt",
        { sessionId: "resident", contentBlocks: [{ type: "text", text: "ping" }] },
        30_000,
      );
      const answered = await prompted;
      expect(answered["result"]).toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(rig.provider.requests()).toBe(1);
      expect(rig.stderr()).not.toContain("factory-carrier:");
      expect(existsSync(join(rig.readyDir, "dsh-closed.json"))).toBe(false);
    } finally {
      rig.child.kill("SIGKILL");
      await rig.provider.close();
    }
  }, 60_000);

  it("invalidates the cached generation after its MCP child dies between turns", async () => {
    const rig = await startRig();
    try {
      expect(await rig.waitFor(() => existsSync(join(rig.readyDir, "dsh-ready.json")), 20_000)).toBe(true);
      await rig.request("initialize", { cwd: rig.dir, provider: "mock", model: "mock-model" });
      rig.request(
        "session/prompt",
        { sessionId: "resident", contentBlocks: [{ type: "text", text: "one" }] },
        30_000,
      ).catch(() => undefined);
      expect(await rig.waitFor(() => rig.provider.requests() === 1, 15_000)).toBe(true);
      // Positive control: the parser observes the runtime's own turn/start notification.
      expect(await rig.waitFor(() => rig.turnsStarted() >= 1, 5_000)).toBe(true);
      expect(rig.turnsStarted()).toBe(1);

      // Kill only the MCP server: the DSH RPC process stays alive with its tools still registered.
      const pid = Number(readFileSync(join(rig.dir, "mcp.pid"), "utf8"));
      process.kill(pid, "SIGKILL");

      expect(await rig.waitFor(() => existsSync(join(rig.readyDir, "dsh-closed.json")), 15_000)).toBe(true);
      expect(JSON.parse(readFileSync(join(rig.readyDir, "dsh-closed.json"), "utf8"))).toMatchObject({
        reason: "connection-lost",
      });
      // The next prompt is rejected by the pre-step gate, so no second provider request happens.
      const before = rig.promptFrames();
      const turnsBefore = rig.turnsStarted();
      // The 5 s timeout bounds the observation window; the window closing is not the rejection signal.
      const raced = await rig
        .request(
          "session/prompt",
          { sessionId: "resident", contentBlocks: [{ type: "text", text: "two" }] },
          5_000,
        )
        .then(
          (frame) => frame,
          () => null,
        );
      // A runtime that answers the rejected step must answer with an error, never a turn result.
      if (raced !== null) expect("error" in raced).toBe(true);
      // No admission in the window: no additional runtime turn and no second provider request.
      expect(rig.turnsStarted()).toBe(turnsBefore);
      expect(rig.provider.requests()).toBe(1);
      expect(rig.promptFrames()).toBe(before + 1);
    } finally {
      rig.child.kill("SIGKILL");
      await rig.provider.close();
    }
  }, 60_000);

  it("matches insert rows by their heading, past a detached comment run", () => {
    // Another insert row, then a blank line and a comment before the shipped carrier: the comment
    // run lands on the carrier's block, so a first-line check would read it as an unnamed row.
    const profile = [
      "- insert:",
      "    - id: mcp-extra",
      "      name: ./extra.ts",
      "",
      "    # the shipped carrier row follows",
      "    - id: mcp-factory",
      "      name: ./factory-carrier-plugin.ts",
      "",
      "- id: sdk-jsonrpc-server",
      "  config:",
      "    startupWaitMs: 0",
    ].join("\n");
    const localRow = "\n- insert:\n    - id: mcp-factory\n      name: /local/plugin.ts\n";
    const overlay = `${stripRows(profile, ["mcp-factory", "sdk-jsonrpc-server"])}\n${localRow}`;
    // The shipped carrier and its comment are gone; the unrelated insert row and the local row stay.
    expect(overlay).not.toContain("./factory-carrier-plugin.ts");
    expect(overlay).not.toContain("shipped carrier row follows");
    expect(overlay).not.toContain("sdk-jsonrpc-server");
    expect(overlay).toContain("- id: mcp-extra");
    expect(overlay.match(/^\s*- id: mcp-factory$/gmu) ?? []).toHaveLength(1);
    expect(overlay).toContain("name: /local/plugin.ts");
  });

  it("refuses a step whose loss lands inside the real pre-step listener", async () => {
    const rig = await startRig({ barrier: true });
    try {
      expect(await rig.waitFor(() => existsSync(join(rig.readyDir, "dsh-ready.json")), 20_000)).toBe(true);
      await rig.request("initialize", { cwd: rig.dir, provider: "mock", model: "mock-model" });
      // The barrier fires inside the real pre-step waterfall: it kills the MCP child and waits for
      // the plugin's own invalidation before the step proceeds, so the gate is closed deterministically.
      const answer = await rig.request(
        "session/prompt",
        { sessionId: "resident", contentBlocks: [{ type: "text", text: "race" }] },
        20_000,
      );
      // The factory listener's own downstream decision is the proof the step was rejected.
      expect(await rig.waitFor(() => existsSync(rig.decisionLog), 10_000)).toBe(true);
      expect(existsSync(rig.barrierLog)).toBe(true);
      const decisions = readFileSync(rig.decisionLog, "utf8")
        .split(String.fromCharCode(10))
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { readonly kind: string });
      expect(decisions).toEqual([{ kind: "reject" }]);
      // The pinned runtime acknowledges `session/prompt` before dispatch, so the refusal is the
      // waterfall's own recorded decision, not a JSON-RPC error frame.
      expect("result" in answer).toBe(true);
      expect(rig.provider.requests()).toBeLessThanOrEqual(1);
      expect(JSON.parse(readFileSync(join(rig.readyDir, "dsh-closed.json"), "utf8"))).toMatchObject({
        reason: "connection-lost",
      });
    } finally {
      rig.child.kill("SIGKILL");
      await rig.provider.close();
    }
  }, 60_000);
});
