import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { generateToken } from "../../packages/hub/src/token.js";
import { cleanupHubs, startHub, type SpawnedHub } from "./fixtures/process.js";
import { makeRepo, type TempRepo } from "./fixtures/repo.js";

const execFileAsync = promisify(execFile);

/** The real entry the child runs: the CLI as an operator invokes it, not an in-process import. */
const CLI = fileURLToPath(new URL("../../packages/hub/src/cli.ts", import.meta.url));

/**
 * `ws` is the Hub's dependency, not this workspace root's, so it resolves from the package that
 * declares it (`fixtures/process.ts` resolves `vite-node` the same way). Only the client surface
 * this file uses is typed here; the package has no types of its own.
 */
interface ClientSocket {
  on(event: string, listener: (data: unknown) => void): void;
  once(event: string, listener: (cause: Error) => void): void;
  terminate(): void;
}

const { WebSocket } = createRequire(new URL("../../packages/hub/package.json", import.meta.url))("ws") as {
  readonly WebSocket: new (url: string, options: { readonly headers: Record<string, string> }) => ClientSocket;
};

/** The token shape only: captured output that matches it printed a bearer (`startup.e2e.ts`). */
const TOKEN_SHAPE = /[A-Za-z0-9_-]{43}/;

let hub: SpawnedHub | undefined;
let temp: TempRepo | undefined;
const sockets: ClientSocket[] = [];

afterEach(async (context) => {
  // Terminated first: the Hub's stop drains connected clients.
  for (const socket of sockets.splice(0)) socket.terminate();
  try {
    hub?.stop();
    hub = undefined;
    // `cleanupHubs` owns the bounded wait and the force-kill; this hook only requests the stop.
    await cleanupHubs(context);
  } finally {
    // The root goes even when the Hub cleanup reports a leak; that error still reaches the test.
    await temp?.cleanup();
    temp = undefined;
  }
});

/** The temp root and a spawned Hub on it; both are removed after the test. */
async function spawn(): Promise<{ readonly hub: SpawnedHub; readonly temp: TempRepo }> {
  const repo = makeRepo();
  // Registered before the await, so a Hub that fails to start leaves no root behind.
  temp = repo;
  const started = await startHub(repo.stateDir);
  hub = started;
  return { hub: started, temp: repo };
}

interface CliRun {
  readonly code: number;
  /** stdout then stderr, exactly as the child wrote them; the leak checks read this. */
  readonly text: string;
  readonly body: unknown;
}

/** The CLI in its own Node process; `stateDir` undefined leaves `MSTAR_HUB_STATE_DIR` unset. */
async function runCli(args: readonly string[], stateDir: string | undefined): Promise<CliRun> {
  const env = { ...process.env };
  if (stateDir === undefined) delete env["MSTAR_HUB_STATE_DIR"];
  else env["MSTAR_HUB_STATE_DIR"] = stateDir;
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      env,
      timeout: 10_000,
    });
    return { code: 0, text: `${stdout}${stderr}`, body: JSON.parse(stdout) };
  } catch (cause) {
    const failure = cause as { readonly code?: unknown; readonly stdout?: string; readonly stderr?: string };
    const stdout = failure.stdout ?? "";
    return {
      code: typeof failure.code === "number" ? failure.code : -1,
      text: `${stdout}${failure.stderr ?? ""}`,
      body: JSON.parse(stdout),
    };
  }
}

/** The three leak shapes: the token, its base64-decoded bytes, and the bare 43-character form. */
function expectNoBearer(text: string, token: string): void {
  expect(text.includes(token)).toBe(false);
  expect(Buffer.from(text).includes(Buffer.from(token, "base64url"))).toBe(false);
  expect(TOKEN_SHAPE.test(text)).toBe(false);
}

function objectOf(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) throw new Error("body is not an object");
  return value as Record<string, unknown>;
}

function errorCodeOf(body: unknown): string {
  const code = objectOf(objectOf(body)["error"])["code"];
  if (typeof code !== "string") throw new Error("error body has no code");
  return code;
}

interface Frame {
  readonly seq: number;
  readonly event: { readonly type: string; readonly factory?: { readonly id: string } };
}

/** A bearer subscriber on `/ws/hub/summary`, open before the CLI runs so no frame is missed. */
async function subscribe(port: number, token: string): Promise<ClientSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/hub/summary`, {
    headers: { authorization: `Bearer ${token}` },
  });
  sockets.push(socket);
  await new Promise<void>((settle, fail) => {
    socket.once("open", () => settle());
    socket.once("error", fail);
  });
  return socket;
}

/** Settles on the first `factory.created` frame this subscriber receives. */
function firstFactoryCreated(socket: ClientSocket): Promise<Frame> {
  return new Promise((settle, fail) => {
    const timer = setTimeout(() => fail(new Error("no factory.created frame within 10 s")), 10_000);
    socket.on("message", (data) => {
      const frame = JSON.parse(String(data)) as Frame;
      if (frame.event.type !== "factory.created") return;
      clearTimeout(timer);
      settle(frame);
    });
  });
}

interface Refusal {
  readonly status: number;
  readonly body: unknown;
}

/**
 * `authedRequest` carries no `Origin`, and a browser page's Origin is the header under test: the
 * same authenticated POST with that one header added.
 */
function postWithOrigin(port: number, token: string, origin: string, body: unknown): Promise<Refusal> {
  return new Promise((settle, fail) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/factories",
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          origin,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.once("error", fail);
        res.once("end", () => {
          settle({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        });
      },
    );
    req.once("error", fail);
    req.end(JSON.stringify(body));
  });
}

describe("cli auth", () => {
  it("creates a factory through the real CLI and delivers factory.created to a bearer subscriber", async () => {
    const started = await spawn();
    const socket = await subscribe(started.hub.port, started.hub.token);
    const created = firstFactoryCreated(socket);

    const run = await runCli(
      ["factory", "create", "cli-e2e", "--port", String(started.hub.port)],
      started.hub.stateDir,
    );

    expect(run.code).toBe(0);
    const body = objectOf(run.body);
    expect(body).toMatchObject({ name: "cli-e2e", charterPath: null, runState: "running" });
    const id = body["id"];
    expect(typeof id).toBe("string");

    const frame = await created;
    expect(frame.event.factory?.id).toBe(id);
    expect(frame.seq).toBeGreaterThan(0);

    expectNoBearer(run.text, started.hub.token);
    // The fixture's raw-stream detector: the 43-character shape or a `Bearer ` value on either pipe.
    expect(started.hub.leaksBearer()).toBe(false);
  });

  it("refuses to run without a state dir, before any request", async () => {
    const started = await spawn();
    const run = await runCli(
      ["factory", "create", "cli-e2e", "--port", String(started.hub.port)],
      undefined,
    );

    expect(run.code).toBe(1);
    expect(errorCodeOf(run.body)).toBe("HUB_STATE_DIR_INVALID");

    expectNoBearer(run.text, started.hub.token);
    expect(started.hub.leaksBearer()).toBe(false);
  });

  it("refuses a token from another state directory", async () => {
    const started = await spawn();
    const other = join(started.temp.root, "other-state");
    mkdirSync(other, { mode: 0o700, recursive: true });
    writeFileSync(join(other, "hub.token"), `${generateToken()}\n`, { mode: 0o600 });

    const run = await runCli(
      ["factory", "create", "cli-e2e", "--port", String(started.hub.port)],
      other,
    );

    expect(run.code).toBe(1);
    expect(errorCodeOf(run.body)).toBe("UNAUTHORIZED");

    expectNoBearer(run.text, started.hub.token);
    expect(started.hub.leaksBearer()).toBe(false);
  });

  it("refuses a factory create from a foreign Origin", async () => {
    const started = await spawn();
    const refused = await postWithOrigin(started.hub.port, started.hub.token, "http://evil.example", {
      name: "cli-e2e",
    });

    expect(refused.status).toBe(403);
    expect(errorCodeOf(refused.body)).toBe("ORIGIN_REFUSED");
  });
});
