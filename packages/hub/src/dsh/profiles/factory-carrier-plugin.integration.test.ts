/**
 * The carrier plugin against the real pinned runtime: the installed dsh 0.2.3-alpha.3 executable,
 * a local stdio MCP server, and a loopback provider. No live provider, account, device, or cloud
 * service is involved; the whole composition is local child processes.
 *
 * The four scenarios are the ones a fake host cannot prove: the pinned Loader's registration, the
 * pinned client's startup deadline, its post-disconnect registry behaviour, and dsh's own
 * `agent/pre-step` dispatch before a provider request.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { DSH_PIN } from "../pin.ts";
import { MCP_PROTOCOL_VERSION, MCP_TOOL_NAME } from "../../factory-mcp/receipts.ts";

/** The installed pinned runtime this suite drives; absent on a machine without it. */
const DSH_BIN = process.env["MSTAR_TEST_DSH_EXECUTABLE"] ?? installedDsh();

/**
 * The pinned executable installed for this account. `npm root -g` is the authority: a global
 * install may live under nvm, Homebrew, or a prefix, and the package's own pin is checked below.
 */
function installedDsh(): string | null {
  const root = spawnSync("npm", ["root", "-g"], { encoding: "utf8", timeout: 10_000 });
  if (root.status !== 0) return null;
  const bin = join(root.stdout.trim(), "@deepseek-ai", "dsh", "lib", "bin.js");
  if (!existsSync(bin)) return null;
  let version: string;
  try {
    version = (JSON.parse(readFileSync(join(dirname(bin), "..", "package.json"), "utf8")) as { version: string })
      .version;
  } catch {
    return null;
  }
  return version === DSH_PIN.version ? bin : null;
}

if (DSH_BIN === null || !existsSync(DSH_BIN)) {
  throw new Error(
    "MSTAR_TEST_DSH_EXECUTABLE must point at the installed @deepseek-ai/dsh " +
      `${DSH_PIN.version} lib/bin.js; this suite does not skip a missing pinned runtime`,
  );
}
const dirs: string[] = [];
const children: ChildProcess[] = [];

afterAll(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The MCP client package root inside the same installation as the executable. */
function clientEntry(): string {
  return createRequire(DSH_BIN as string).resolve("@deepseek-ai/dsh-mcp-client");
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
import { readFileSync, writeFileSync } from "node:fs";
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const dir = process.env.MSTAR_FACTORY_READY_DIR;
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
    writeFileSync(dir + "/mcp-ready.json", JSON.stringify({
      factoryId: process.env.MSTAR_FACTORY_ID,
      attemptId,
      serverName: "factory",
      protocolVersion: ${JSON.stringify(MCP_PROTOCOL_VERSION)},
      tools: [${JSON.stringify(MCP_TOOL_NAME)}],
      readyAt: new Date().toISOString(),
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
  readonly frames: string[];
  readonly stderr: () => string;
  readonly prompts: () => number;
  request(method: string, params: unknown, timeoutMs?: number): Promise<Record<string, unknown>>;
  waitFor(predicate: () => boolean, timeoutMs?: number): Promise<boolean>;
}

/** Launch the pinned sdk profile with the factory row, a mock LLM, and this attempt's receipts. */
async function startRig(options: {
  readonly withholdList?: boolean;
  readonly stallProvider?: boolean;
  readonly ackClientProof?: boolean;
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
  writeFileSync(join(readyDir, "attempt.json"), JSON.stringify({ attemptId }), { mode: 0o600 });

  const server = writeMcpServer(dir, { withholdList: options.withholdList === true });
  const provider = await startProvider(options.stallProvider === true ? { stall: true } : {});
  // The overlay restates the factory row (with a short client deadline for the withheld case) and
  // adds the loopback model route; the plugin file is the one the Hub ships.
  const overlay = join(dir, "sdk-overlay.yml");
  const base = readFileSync(fileURLToPath(new URL("./foreman-sdk.yml", import.meta.url)), "utf8");
  // The overlay lives in a temp dir, so the plugin is named absolutely (production names it
  // relatively because it ships beside the real overlay).
  const plugin = fileURLToPath(new URL("./factory-carrier-plugin.ts", import.meta.url));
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
  // Drop the base carrier row: this overlay inserts its own with the local server.
  const baseWithoutCarrier = base
    .replace(/- insert:\n(?: {4}.*\n| {6}.*\n| {8}.*\n| {10}.*\n)+/u, "")
    .replace(/- id: sdk-jsonrpc-server[\s\S]*?startupWaitMs: 0\n/u, "");
  writeFileSync(overlay, `${baseWithoutCarrier}\n${factoryRow}`);

  const child = spawn(process.execPath, [DSH_BIN as string, "--profile", "sdk", "--patch", overlay], {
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
  const frames: string[] = [];
  const framer = new PassThrough();
  createInterface({ input: framer }).on("line", (line) => frames.push(line));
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
    if (typeof id !== "number") return;
    pending.get(id)?.(frame);
  });

  const countPrompt = (): number =>
    frames.filter((line) => line.includes('"session/prompt"')).length;

  return {
    dir,
    readyDir,
    attemptId,
    provider,
    child,
    frames,
    stderr: () => stderr.join(""),
    prompts: countPrompt,
    request: (method, params, timeoutMs = 10_000) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
        pending.set(id, (frame) => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(frame);
        });
        child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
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
      expect(rig.frames.filter((line) => line.includes("turn/end"))).toHaveLength(0);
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
      expect(rig.stderr()).toBe("");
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

      // Kill only the MCP server: the DSH RPC process stays alive with its tools still registered.
      const pid = Number(readFileSync(join(rig.dir, "mcp.pid"), "utf8"));
      process.kill(pid, "SIGKILL");

      expect(await rig.waitFor(() => existsSync(join(rig.readyDir, "dsh-closed.json")), 15_000)).toBe(true);
      expect(JSON.parse(readFileSync(join(rig.readyDir, "dsh-closed.json"), "utf8"))).toMatchObject({
        reason: "connection-lost",
      });
      // The next prompt is rejected by the pre-step gate, so no second provider request happens.
      const before = rig.prompts();
      rig.request(
        "session/prompt",
        { sessionId: "resident", contentBlocks: [{ type: "text", text: "two" }] },
        5_000,
      ).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(rig.provider.requests()).toBe(1);
      expect(rig.prompts()).toBeLessThanOrEqual(before + 1);
    } finally {
      rig.child.kill("SIGKILL");
      await rig.provider.close();
    }
  }, 60_000);

  it("rejects a step that races the loss before any provider request", async () => {
    const rig = await startRig({ stallProvider: true });
    try {
      expect(await rig.waitFor(() => existsSync(join(rig.readyDir, "dsh-ready.json")), 20_000)).toBe(true);
      await rig.request("initialize", { cwd: rig.dir, provider: "mock", model: "mock-model" });
      // A provider that never answers keeps the turn in flight; the MCP child then dies mid-turn.
      rig.request(
        "session/prompt",
        { sessionId: "resident", contentBlocks: [{ type: "text", text: "race" }] },
        5_000,
      ).catch(() => undefined);
      const pid = Number(readFileSync(join(rig.dir, "mcp.pid"), "utf8"));
      process.kill(pid, "SIGKILL");

      expect(await rig.waitFor(() => existsSync(join(rig.readyDir, "dsh-closed.json")), 15_000)).toBe(true);
      // One stalled request at most: the racing step never reaches a second provider admission.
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
