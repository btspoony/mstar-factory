import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupHubs,
  containsBytes,
  containsSecret,
  containsTokenShape,
  reap,
  runCli,
  startHub,
  type CliResult,
  type SpawnedHub,
} from "./fixtures/process.js";
import { makeRepo, type TempRepo } from "./fixtures/repo.js";

/**
 * `ws` is the Hub's dependency, not this workspace root's, so it resolves from the package that
 * declares it (`fixtures/process.ts` resolves `vite-node` the same way). Only the client surface
 * this file uses is typed here; the package has no types of its own.
 */
interface ClientSocket {
  on(event: string, listener: (data: unknown) => void): void;
  off(event: string, listener: (data: unknown) => void): void;
  once(event: string, listener: (cause: Error) => void): void;
  terminate(): void;
}

const { WebSocket } = createRequire(new URL("../../packages/hub/package.json", import.meta.url))("ws") as {
  readonly WebSocket: new (url: string, options: { readonly headers: Record<string, string> }) => ClientSocket;
};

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

/** The child's environment with `MSTAR_HUB_STATE_DIR` set, or absent when no state dir is given. */
function cliEnv(stateDir: string | undefined): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (stateDir === undefined) delete env["MSTAR_HUB_STATE_DIR"];
  else env["MSTAR_HUB_STATE_DIR"] = stateDir;
  return env;
}

function objectOf(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) throw new Error("body is not an object");
  return value as Record<string, unknown>;
}

/**
 * The parsed body, but only after the capture passed the secret gate: no byte of a token-bearing
 * stream can reach `JSON.parse`'s message (V8 quotes the input) or a matcher's received-value diff.
 * The parse error is deliberately generic for the same reason.
 */
function bodyOf(run: CliResult, credentials: readonly string[]): unknown {
  for (const credential of credentials) {
    expectNoSecret("cli stdout", run.stdout, credential);
    expectNoSecret("cli stderr", run.stderr, credential);
  }
  try {
    return JSON.parse(run.stdout.toString("utf8"));
  } catch {
    throw new Error("CLI stdout is not JSON");
  }
}

function errorCodeOf(body: unknown): string {
  const code = objectOf(objectOf(body)["error"])["code"];
  if (typeof code !== "string") throw new Error("error body has no code");
  return code;
}

/**
 * The secret gate for one stream: the credential's UTF-8 bytes, the 32 bytes it was generated
 * from, and any bearer-shaped run must all be absent. A failure names the stream and the form only
 * — the value never reaches a matcher argument or a message.
 */
function expectNoSecret(label: string, bytes: Buffer, token: string): void {
  const found = containsSecret(bytes, token);
  expect(found === "none", `${label}: ${found}`).toBe(true);
  expect(containsTokenShape(bytes), `${label}: token shape`).toBe(false);
}

/**
 * Stops the Hub, awaits its exit, and only then asserts over the complete capture: a leak in a
 * shutdown line, in the Origin-refusal path, or in a byte the pipe delivered after `exit` is
 * covered. Every CLI run's own stdout/stderr is checked in the same pass.
 */
async function expectNoLeakAfterExit(
  started: { readonly hub: SpawnedHub },
  credentials: readonly string[],
  runs: readonly CliResult[],
): Promise<void> {
  started.hub.stop();
  expect(await started.hub.exited).toEqual({ code: 0, signal: null });
  // The gate must search real bytes: an empty or pre-exit capture would pass every check below.
  expect(started.hub.stdoutBytes().length).toBeGreaterThan(0);

  for (const credential of credentials) {
    expectNoSecret("hub stdout", started.hub.stdoutBytes(), credential);
    expectNoSecret("hub stderr", started.hub.stderrBytes(), credential);
    expectNoSecret("hub output", started.hub.outputBytes(), credential);
    for (const run of runs) {
      expectNoSecret("cli stdout", run.stdout, credential);
      expectNoSecret("cli stderr", run.stderr, credential);
    }
  }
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

/**
 * Settles on the first `factory.created` frame this subscriber receives. Every exit path removes
 * this wait's listener and timer, so a closed socket or a timeout cannot surface later as an
 * unhandled rejection or leave a live listener behind the test.
 */
function firstFactoryCreated(socket: ClientSocket): Promise<Frame> {
  return new Promise((settle, fail) => {
    const malformed = "summary socket received a malformed frame";
    const finish = (error: Error | undefined, frame?: Frame): void => {
      clearTimeout(timer);
      socket.off("message", onMessage);
      socket.off("close", onClose);
      if (error === undefined) settle(frame as Frame);
      else fail(error);
    };
    const onMessage = (data: unknown): void => {
      let frame: Frame;
      try {
        const parsed: unknown = JSON.parse(String(data));
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          typeof (parsed as { seq?: unknown }).seq !== "number" ||
          typeof (parsed as { event?: { type?: unknown } }).event?.type !== "string"
        ) {
          finish(new Error(malformed));
          return;
        }
        frame = parsed as Frame;
      } catch {
        // The parse error quotes the received bytes; only the fixed text may leave this wait.
        finish(new Error(malformed));
        return;
      }
      if (frame.event.type === "factory.created") finish(undefined, frame);
    };
    const onClose = (): void => finish(new Error("summary socket closed before a factory.created frame"));
    const timer = setTimeout(() => finish(new Error("no factory.created frame within 10 s")), 10_000);
    socket.on("message", onMessage);
    socket.on("close", onClose);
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
          const status = res.statusCode ?? 0;
          // Parsed inside the try: `JSON.parse` quotes its input, so a non-JSON refusal body must
          // never reach the parse error's own message.
          try {
            settle({ status, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
          } catch {
            fail(new Error(`foreign-origin response is not JSON (status ${status})`));
          }
        });
      },
    );
    req.once("error", fail);
    req.end(JSON.stringify(body));
  });
}

describe("raw byte leak seams", () => {
  /**
   * The review's finding: a capture that decodes to UTF-8 on the way in cannot retain a credential
   * whose 32 generated bytes are not valid UTF-8, so the decoded arm has to read the bytes.
   */
  const generated = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 7 + 0x80) % 256));
  const token = generated.toString("base64url");

  it("detects the token's decoded bytes even when they are not valid UTF-8", () => {
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(containsSecret(generated, token)).toBe("decoded");
    // What a string capture would have produced: the needle is gone, so the leak would have passed.
    expect(containsBytes(Buffer.from(generated.toString("utf8"), "utf8"), generated)).toBe(false);
  });

  it("names the text and shape forms and leaves a clean stream alone", () => {
    expect(containsSecret(Buffer.from(`bearer ${token}\n`, "utf8"), token)).toBe("text");
    expect(containsSecret(Buffer.from("a".repeat(43), "utf8"), token)).toBe("shape");
    expect(containsTokenShape(Buffer.from("a".repeat(42), "utf8"))).toBe(false);
    expect(containsSecret(Buffer.from("hub: listening\n", "utf8"), token)).toBe("none");
  });

  it("rejects a non-JSON foreign-origin refusal with fixed text and no body bytes", async () => {
    const sentinel = "not-json-sentinel-for-the-refusal";
    const server = createServer((_request, response) => {
      response.statusCode = 403;
      response.end(sentinel);
    });
    await new Promise<void>((settle) => server.listen(0, "127.0.0.1", settle));
    try {
      const { port } = server.address() as AddressInfo;
      const message = await rejectionOf(() =>
        postWithOrigin(port, token, "http://evil.example", {}),
      );

      expect(message).toBe("foreign-origin response is not JSON (status 403)");
      expect(containsSecret(Buffer.from(message, "utf8"), sentinel)).toBe("none");
    } finally {
      await new Promise<void>((settle) => server.close(() => settle()));
    }
  });

  it("fails a summary wait on close with fixed text and no timer left", async () => {
    vi.useFakeTimers();
    try {
      const socket = new EventEmitter() as unknown as ClientSocket;
      const waiting = firstFactoryCreated(socket);

      (socket as unknown as EventEmitter).emit("close", 1006);

      expect(await rejectionOf(() => waiting)).toBe(
        "summary socket closed before a factory.created frame",
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a summary wait on a malformed frame with a body-free diagnostic and no timer left", async () => {
    vi.useFakeTimers();
    try {
      for (const payload of [
        "not json: summary-frame-sentinel",
        JSON.stringify({ seq: 1, event: null }),
        JSON.stringify({ event: { type: "factory.created" } }),
        JSON.stringify({ seq: 2, event: { type: 7 } }),
      ]) {
        const socket = new EventEmitter() as unknown as ClientSocket;
        const waiting = firstFactoryCreated(socket);

        (socket as unknown as EventEmitter).emit("message", payload);

        expect(await rejectionOf(() => waiting)).toBe(
          "summary socket received a malformed frame",
        );
        expect((socket as unknown as EventEmitter).listenerCount("message")).toBe(0);
        expect((socket as unknown as EventEmitter).listenerCount("close")).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a summary wait on timeout with fixed text and no timer left", async () => {
    vi.useFakeTimers();
    try {
      const socket = new EventEmitter() as unknown as ClientSocket;
      const waiting = firstFactoryCreated(socket);

      vi.advanceTimersByTime(10_000);

      expect(await rejectionOf(() => waiting)).toBe("no factory.created frame within 10 s");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a CLI run at its deadline and still owns the process", async (context) => {
    const stateDir = await mkdtemp(join(tmpdir(), "mstar-cli-deadline-"));
    await writeFile(join(stateDir, "hub.token"), "test-token\n");
    // Accepts and never answers: the CLI's POST is in flight when its deadline arrives.
    const blackhole = createNetServer((socket) => socket.on("data", () => undefined));
    await new Promise<void>((settle) => blackhole.listen(0, "127.0.0.1", settle));
    try {
      const { port } = blackhole.address() as AddressInfo;
      const startedAt = Date.now();
      const run = await runCli(
        ["factory", "create", "cli-e2e", "--port", String(port)],
        { ...process.env, MSTAR_HUB_STATE_DIR: stateDir },
        { timeoutMs: 500 },
      );

      expect(run.timedOut).toBe(true);
      expect(["SIGINT", "SIGKILL"]).toContain(run.signal);
      expect(run.exitCode).toBeNull();
      expect(Buffer.isBuffer(run.stdout)).toBe(true);
      expect(Buffer.isBuffer(run.stderr)).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(6_000);
      // The child is already reaped; cleanup must not throw for it.
      await cleanupHubs(context);
    } finally {
      await new Promise<void>((settle) => blackhole.close(() => settle()));
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it("rejects a failed spawn through the owned call, not an unhandled child error", async () => {
    // A private, empty directory: the interpreter path is guaranteed absent for this case only,
    // so no pre-existing executable can turn the spawn failure into a different program.
    const dir = await mkdtemp(join(tmpdir(), "mstar-cli-no-interpreter-"));
    try {
      const missing = join(dir, "hub");

      // Node returns a child without a PID and emits `error` asynchronously when the command is
      // missing: the fixture must own that event and reject this call with its cause.
      await expect(runCli(["--help"], process.env, { interpreter: missing })).rejects.toThrow(
        /ENOENT/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns a normal CLI run without a timeout or signal", async () => {
    const run = await runCli(["--help"], process.env);

    expect(run.exitCode).toBe(0);
    expect(run.timedOut).toBe(false);
    expect(run.signal).toBeNull();
  });
});

/** The rejection message of a promise-returning body, so a diagnostic can be asserted. */
async function rejectionOf(body: () => Promise<unknown>): Promise<string> {
  try {
    await body();
    return "<no error>";
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
}

/** The thrown message, so a regression can prove what a failure diagnostic would print. */
function messageOf(body: () => unknown): string {
  try {
    body();
    return "<no error>";
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
}

describe("diagnostic safety", () => {
  const token = randomBytes(32).toString("base64url");
  const runOf = (stdout: string): CliResult => ({
    exitCode: 1,
    signal: null,
    stdout: Buffer.from(stdout, "utf8"),
    stderr: Buffer.alloc(0),
    timedOut: false,
    treeDisposition: "none",
    treeNotes: [],
  });

  it("refuses a token-bearing body before any matcher sees it", () => {
    // Valid JSON with the token in an unexpected field: `toMatchObject` would print the object.
    const message = messageOf(() => bodyOf(runOf(JSON.stringify({ name: token })), [token]));
    expect(message).toContain("cli stdout: text");
    expect(containsSecret(Buffer.from(message, "utf8"), token)).toBe("none");
  });

  it("keeps a malformed capture out of the parse error", () => {
    // `JSON.parse` quotes the offending input in its own message: the disclosure path being closed.
    expect(messageOf(() => JSON.parse("not json"))).toContain("not json");
    expect(messageOf(() => bodyOf(runOf("not json"), []))).toBe("CLI stdout is not JSON");
  });

  it("gates a malformed token-bearing capture before parsing it", () => {
    const message = messageOf(() => bodyOf(runOf(`x${token}`), [token]));
    expect(message).toContain("cli stdout: text");
    expect(containsSecret(Buffer.from(message, "utf8"), token)).toBe("none");
  });
});

describe("cli auth", () => {
  it("creates a factory through the real CLI and delivers factory.created to a bearer subscriber", async () => {
    const started = await spawn();
    const socket = await subscribe(started.hub.port, started.hub.token);
    const created = firstFactoryCreated(socket);

    const [run, frame] = await Promise.all([
      runCli(
        ["factory", "create", "cli-e2e", "--port", String(started.hub.port)],
        cliEnv(started.hub.stateDir),
      ),
      created,
    ]);

    expect(run.exitCode).toBe(0);
    expect(run.timedOut).toBe(false);
    expect(run.signal).toBeNull();
    const body = objectOf(bodyOf(run, [started.hub.token]));
    expect(body).toMatchObject({ name: "cli-e2e", charterPath: null, runState: "running" });
    const id = body["id"];
    expect(typeof id).toBe("string");

    expect(frame.event.factory?.id).toBe(id);
    expect(frame.seq).toBeGreaterThan(0);

    // Released before the stop, so the drain waits on nothing this test still holds.
    socket.terminate();
    await expectNoLeakAfterExit(started, [started.hub.token], [run]);
  });

  it("refuses to run without a state dir, before any request", async () => {
    const started = await spawn();
    const run = await runCli(
      ["factory", "create", "cli-e2e", "--port", String(started.hub.port)],
      cliEnv(undefined),
    );

    expect(run.exitCode).toBe(1);
    expect(errorCodeOf(bodyOf(run, [started.hub.token]))).toBe("HUB_STATE_DIR_INVALID");

    await expectNoLeakAfterExit(started, [started.hub.token], [run]);
  });

  it("refuses a token from another state directory", async () => {
    const started = await spawn();
    // A real second bearer: the CLI supplies it, the Hub never accepts it, and both must stay out
    // of every capture.
    const wrongToken = randomBytes(32).toString("base64url");
    const other = join(started.temp.root, "other-state");
    mkdirSync(other, { mode: 0o700, recursive: true });
    writeFileSync(join(other, "hub.token"), `${wrongToken}\n`, { mode: 0o600 });

    const run = await runCli(
      ["factory", "create", "cli-e2e", "--port", String(started.hub.port)],
      cliEnv(other),
    );

    expect(run.exitCode).toBe(1);
    expect(errorCodeOf(bodyOf(run, [started.hub.token, wrongToken]))).toBe("UNAUTHORIZED");

    await expectNoLeakAfterExit(started, [started.hub.token, wrongToken], [run]);
  });

  it("refuses a factory create from a foreign Origin", async () => {
    const started = await spawn();
    const refused = await postWithOrigin(started.hub.port, started.hub.token, "http://evil.example", {
      name: "cli-e2e",
    });

    expect(refused.status).toBe(403);
    expect(errorCodeOf(refused.body)).toBe("ORIGIN_REFUSED");

    await expectNoLeakAfterExit(started, [started.hub.token], []);
  });
});

describe("fixture teardown ownership", () => {
  const never = (): Promise<void> => new Promise(() => undefined);

  it("waits for pipe closure even when an exit code is already set", async () => {
    let closed = false;
    const exited = new Promise<void>((settle) => {
      setTimeout(() => {
        closed = true;
        settle();
      }, 30);
    });

    const outcome = await reap(
      [{ child: { exitCode: 0, signalCode: null, kill: () => true }, exited, stopping: false }],
      { killGraceMs: 500 },
    );

    expect(closed).toBe(true);
    expect(outcome).toEqual({ killed: [], leaked: [] });
  });

  it("bounds a child whose pipes never close and reports it", async () => {
    const kill = vi.fn(() => true);
    const startedAt = Date.now();

    const outcome = await reap(
      [{ child: { exitCode: null, signalCode: null, kill }, exited: never(), stopping: false }],
      { killGraceMs: 40 },
    );

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(outcome.killed).toHaveLength(1);
    expect(outcome.leaked).toHaveLength(1);
  });

  it("rechecks status after the stop grace and never counts an exited child as killed", async () => {
    const kill = vi.fn(() => true);
    const child: {
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: () => boolean;
    } = { exitCode: null, signalCode: null, kill };
    const exited = new Promise<void>((settle) => {
      // The child exits during the grace; its pipes only drain after the grace expires.
      setTimeout(() => {
        child.exitCode = 0;
      }, 20);
      setTimeout(settle, 80);
    });

    const outcome = await reap([{ child, exited, stopping: true }], {
      stopGraceMs: 60,
      killGraceMs: 500,
    });

    expect(kill).not.toHaveBeenCalled();
    expect(outcome.killed).toEqual([]);
    expect(outcome.leaked).toEqual([]);
  });

  it("does not count a kill that was not delivered as a forced stop", async () => {
    const kill = vi.fn(() => false);

    const outcome = await reap(
      [{ child: { exitCode: null, signalCode: null, kill }, exited: never(), stopping: false }],
      { killGraceMs: 40 },
    );

    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(outcome.killed).toEqual([]);
    expect(outcome.leaked).toHaveLength(1);
  });

  it("does not treat a rejected close promise as drained pipes", async () => {
    const kill = vi.fn(() => true);

    const outcome = await reap(
      [
        {
          child: { exitCode: null, signalCode: null, kill },
          exited: Promise.reject(new Error("kill EPERM")),
          stopping: false,
        },
      ],
      { killGraceMs: 40 },
    );

    expect(outcome.killed).toHaveLength(1);
    expect(outcome.leaked).toHaveLength(1);
  });

  it("gives a requested stop its grace before killing", async () => {
    const kill = vi.fn(() => true);
    const exited = new Promise<void>((settle) => setTimeout(settle, 20));

    const outcome = await reap(
      [{ child: { exitCode: null, signalCode: null, kill }, exited, stopping: true }],
      { stopGraceMs: 500, killGraceMs: 500 },
    );

    expect(kill).not.toHaveBeenCalled();
    expect(outcome).toEqual({ killed: [], leaked: [] });
  });

  it("kills a requested stop that outlives its grace, then still waits for close", async () => {
    const kill = vi.fn(() => true);
    const exited = new Promise<void>((settle) => setTimeout(settle, 80));

    const outcome = await reap(
      [{ child: { exitCode: null, signalCode: null, kill }, exited, stopping: true }],
      { stopGraceMs: 20, killGraceMs: 500 },
    );

    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(outcome.killed).toHaveLength(1);
    expect(outcome.leaked).toEqual([]);
  });
});
