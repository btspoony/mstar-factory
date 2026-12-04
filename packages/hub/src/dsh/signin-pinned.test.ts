// The pinned composition is real: the exact dsh packages of the pin run in one in-memory Cordis
// container, and the only network peer is a loopback mock platform. No launcher, profile directory,
// child process or live provider is involved.
import { DeepSeekAccount } from "@deepseek-ai/dsh-deepseek-account";
import AuthorizationService from "@deepseek-ai/dsh-authorization";
import LocalCredentialProvider from "@deepseek-ai/dsh-credentials-local";
import WebServer from "@deepseek-ai/dsh-host-webserver";
import { Context } from "@deepseek-ai/cordis";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- the console sign-in plug-in is plain JavaScript and ships no declaration file.
import { apply as pluginApply, inject as pluginInject, internals, name as pluginName } from "./profiles/factory-console-signin/index.js";

interface AttemptView {
  id: string;
  phase: string;
  authorizeUrl?: string;
  expiresAt?: number;
  errorCode?: string;
}

interface Update {
  type: "snapshot" | "credentials-changed";
  state: { attempt: AttemptView | null };
}

const UPDATE_TYPES: Record<string, true> = { snapshot: true, "credentials-changed": true };
const STATUSES: Record<string, true> = { "signed-out": true, "credential-stored": true };
const PHASES: Record<string, true> = {
  initializing: true, "waiting-browser": true, exchanging: true, committing: true,
  succeeded: true, cancelled: true, expired: true, failed: true,
};
const ERROR_CODES: Record<string, true> = { "no-response": true, network: true, protocol: true, expired: true, storage: true };

/** The wire shape before validation; every member is checked before use. */
interface RawUpdate {
  type?: unknown;
  state?: {
    status?: unknown;
    links?: { usageUrl?: unknown; topUpUrl?: unknown } | null;
    attempt?: { id?: unknown; phase?: unknown; authorizeUrl?: unknown; expiresAt?: unknown; errorCode?: unknown } | null;
  } | null;
}

function failFrame(frame: string, reason: string): never {
  throw new Error(`stdout frame is not an AccountUpdate (${reason}): ${frame}`);
}

/** Rejects anything the pinned account service would not have emitted as an AccountUpdate. */
function parseUpdate(frame: string): Update {
  let value: RawUpdate;
  try {
    value = JSON.parse(frame) as RawUpdate;
  } catch {
    throw new Error(`stdout frame is not JSON: ${JSON.stringify(frame)}`);
  }
  if (typeof value !== "object" || value === null) failFrame(frame, "object");
  if (typeof value.type !== "string" || UPDATE_TYPES[value.type] !== true) failFrame(frame, "type");
  const state = value.state;
  if (typeof state !== "object" || state === null) failFrame(frame, "state");
  if (typeof state.status !== "string" || STATUSES[state.status] !== true) failFrame(frame, "state.status");
  const links = state.links;
  if (typeof links !== "object" || links === null) failFrame(frame, "state.links");
  if (typeof links.usageUrl !== "string" || typeof links.topUpUrl !== "string") failFrame(frame, "state.links");
  const attempt = state.attempt;
  if (attempt !== null) {
    if (typeof attempt !== "object" || attempt === undefined) failFrame(frame, "state.attempt");
    if (typeof attempt.id !== "string") failFrame(frame, "state.attempt.id");
    if (typeof attempt.phase !== "string" || PHASES[attempt.phase] !== true) failFrame(frame, "state.attempt.phase");
    if (attempt.authorizeUrl !== undefined && typeof attempt.authorizeUrl !== "string") failFrame(frame, "authorizeUrl");
    if (attempt.expiresAt !== undefined && typeof attempt.expiresAt !== "number") failFrame(frame, "expiresAt");
    if (attempt.errorCode !== undefined && (typeof attempt.errorCode !== "string" || ERROR_CODES[attempt.errorCode] !== true)) failFrame(frame, "errorCode");
  }
  return value as unknown as Update;
}

interface Platform {
  origin: string;
  readonly calls: { init: number; exchange: number; cancel: string[] };
  /** Resolves once auth_cancel reached the mock. */
  readonly cancelled: Promise<void>;
  state(): string | undefined;
  release(): void;
  close(): Promise<void>;
}

/** The pinned platform protocol: bounded JSON envelopes around three auth endpoints. */
async function startPlatform(options: { failExchange?: boolean; holdExchange?: boolean }): Promise<Platform> {
  const calls = { init: 0, exchange: 0, cancel: [] as string[] };
  let state: string | undefined;
  let origin = "";
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let recordCancel!: () => void;
  const cancelled = new Promise<void>((resolve) => { recordCancel = resolve; });
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", origin);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      const reply = (bizCode: number, bizData: unknown): void => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { biz_code: bizCode, biz_data: bizData } }));
      };
      if (url.pathname === "/auth-api/v0/dsh/auth_init") {
        calls.init += 1;
        state = String(body["state"]);
        reply(0, { authorize_url: `${origin}/dsh/authorize`, authorize_id: "authorize-1", expires_in: 600 });
        return;
      }
      if (url.pathname === "/auth-api/v0/dsh/auth_exchange") {
        calls.exchange += 1;
        if (options.failExchange === true) {
          reply(40003, {});
          return;
        }
        if (options.holdExchange === true) await held;
        reply(0, { token: "pinned-test-token", authorized_url: `${origin}/dsh/authorized` });
        return;
      }
      if (url.pathname === "/auth-api/v0/dsh/auth_cancel") {
        calls.cancel.push(String(body["authorize_id"]));
        recordCancel();
        reply(0, {});
        return;
      }
      res.writeHead(404).end();
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    calls,
    cancelled,
    state: () => state,
    release,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error === undefined ? resolve() : reject(error)))),
  };
}

interface CompositionOptions {
  attemptTimeoutMs?: number;
  failExchange?: boolean;
  holdExchange?: boolean;
}

interface Composition {
  platform: Platform;
  port: number;
  stdin: PassThrough;
  host: string;
  updates(): Update[];
  waitForPhase(phase: string): Promise<Update>;
  exitCode: Promise<number>;
  /** Sends one HTTP request to the pinned listener and resolves its status. */
  request(path: string, host?: string, method?: string): Promise<number>;
  close(): Promise<void>;
}

async function compose(options: CompositionOptions = {}): Promise<Composition> {
  const home = await mkdtemp(join(tmpdir(), "signin-pinned-"));
  const platform = await startPlatform(options);
  const lines: string[] = [];
  const waiters = new Set<() => void>();
  const stdin = new PassThrough();
  internals.stdin = stdin;
  internals.stdout = {
    write(text: string, done?: () => void): boolean {
      lines.push(text);
      done?.();
      for (const wake of waiters) wake();
      waiters.clear();
      return true;
    },
  };
  internals.stderr = {
    write(text: string, done?: () => void): boolean {
      done?.();
      return true;
    },
  };
  let settleExit!: (code: number) => void;
  const exitCode = new Promise<number>((resolve) => { settleExit = resolve; });
  const ctx = new Context();
  const root = ctx.extend({ appExit: (code: number) => { settleExit(code); } });
  await root.plugin(LocalCredentialProvider, { path: join(home, ".credentials.yaml"), watch: false });
  await root.plugin(AuthorizationService);
  await root.plugin(WebServer, { host: "127.0.0.1", port: 0 });
  await root.plugin(DeepSeekAccount, {
    platformOrigin: platform.origin,
    allowLoopbackHttp: true,
    attemptTimeoutMs: options.attemptTimeoutMs ?? 60_000,
  });
  await root.plugin({ name: pluginName, inject: pluginInject, apply: pluginApply });
  const port = root.webServer.port;
  if (port === undefined) throw new Error("the pinned webserver did not bind");
  // The Hub's first stdin line; the plug-in starts exactly one attempt per process.
  stdin.write("start\n");

  const updates = (): Update[] => {
    const text = lines.join("");
    if (text.length === 0) return [];
    // Every frame is one JSON line terminated by LF; an unterminated tail is a truncation.
    if (!text.endsWith("\n")) throw new Error(`stdout ended with an unterminated frame: ${JSON.stringify(text)}`);
    return text.slice(0, -1).split("\n").map(parseUpdate);
  };
  const waitForPhase = async (phase: string): Promise<Update> => {
    for (;;) {
      const match = updates().findLast((update) => update.state.attempt?.phase === phase);
      if (match !== undefined) return match;
      await new Promise<void>((resolve) => { waiters.add(resolve); });
    }
  };
  return {
    platform,
    port,
    stdin,
    host: `127.0.0.1:${port}`,
    updates,
    waitForPhase,
    exitCode,
    request: (path: string, host = `127.0.0.1:${port}`, method = "GET") =>
      new Promise<number>((resolve, reject) => {
        const request = httpRequest({ host: "127.0.0.1", port, path, method, headers: { host } }, (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        });
        request.on("error", reject);
        request.end();
      }),
    close: async () => {
      await root.fiber.dispose();
      await platform.close();
      await rm(home, { recursive: true, force: true });
    },
  };
}

/** Every stdout line parsed and validated as a token-free AccountUpdate. */
function expectProtocolLines(run: Composition): Update[] {
  const updates = run.updates();
  expect(updates.length).toBeGreaterThan(0);
  for (const update of updates) expect(JSON.stringify(update)).not.toContain('"token"');
  return updates;
}

const open: Composition[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((run) => run.close()));
});

async function start(options: CompositionOptions = {}): Promise<Composition> {
  const run = await compose(options);
  open.push(run);
  return run;
}

describe("pinned sign-in journeys", () => {
  it("reports waiting-browser and succeeds through the real callback listener", async () => {
    const run = await start();
    const waiting = await run.waitForPhase("waiting-browser");
    expect(waiting.state.attempt?.authorizeUrl).toBe(`${run.platform.origin}/dsh/authorize`);
    expect(typeof waiting.state.attempt?.expiresAt).toBe("number");
    const attemptId = waiting.state.attempt?.id;

    expect(await run.request(`/oauth/callback?code=code-1&state=${run.platform.state() ?? ""}`)).toBe(302);
    expect(await run.exitCode).toBe(0);

    const updates = expectProtocolLines(run);
    expect(updates.at(-1)?.state.attempt?.phase).toBe("succeeded");
    expect(updates.at(-1)?.state.attempt?.id).toBe(attemptId);
    expect(run.platform.calls).toMatchObject({ init: 1, exchange: 1 });
  });

  it("cancels the named dsh attempt and records auth_cancel", async () => {
    const run = await start();
    const waiting = await run.waitForPhase("waiting-browser");
    run.stdin.write(`cancel ${waiting.state.attempt?.id ?? ""}\n`);

    expect(await run.exitCode).toBe(2);
    const updates = expectProtocolLines(run);
    expect(updates.at(-1)?.state.attempt?.phase).toBe("cancelled");
    await run.platform.cancelled;
    expect(run.platform.calls.cancel).toEqual(["authorize-1"]);
    expect(run.platform.calls.exchange).toBe(0);
  });

  it("expires on the attempt ceiling without a browser callback", async () => {
    // The attempt ceiling is a real timer in the pinned account service; only its own clock can fire it.
    // A 1.5 s ceiling leaves the local auth_init far more room than the previous 150 ms under load.
    const run = await start({ attemptTimeoutMs: 1_500 });
    await run.waitForPhase("waiting-browser");

    expect(await run.exitCode).toBe(3);
    const updates = expectProtocolLines(run);
    expect(updates.at(-1)?.state.attempt?.phase).toBe("expired");
    expect(run.platform.calls.exchange).toBe(0);
  }, 10_000);

  it("fails with dsh's error code when the platform rejects the exchange", async () => {
    const run = await start({ failExchange: true });
    await run.waitForPhase("waiting-browser");

    expect(await run.request(`/oauth/callback?code=code-1&state=${run.platform.state() ?? ""}`)).toBe(204);
    expect(await run.exitCode).toBe(4);
    const updates = expectProtocolLines(run);
    expect(updates.at(-1)?.state.attempt?.phase).toBe("failed");
    expect(updates.at(-1)?.state.attempt?.errorCode).toBe("protocol");
  });
});

describe("pinned callback rejection matrix", () => {
  it("answers 404/400/410 for every non-admitted callback", async () => {
    const run = await start({ holdExchange: true });
    await run.waitForPhase("waiting-browser");
    const state = run.platform.state() ?? "";
    const valid = `?code=code-1&state=${state}`;

    // Another host and another path reach next(), and the console profile has no route or fallback seat.
    expect(await run.request(`/oauth/callback${valid}`, "evil.example")).toBe(404);
    expect(await run.request(`/not-oauth/callback${valid}`)).toBe(404);
    // A wrong, missing or duplicated state, a missing or duplicated code, and a non-GET method.
    expect(await run.request(`/oauth/callback?code=code-1&state=${state.slice(0, -1)}`)).toBe(400);
    expect(await run.request(`/oauth/callback?code=code-1`)).toBe(400);
    expect(await run.request(`/oauth/callback?code=code-1&state=${state}&state=${state}`)).toBe(400);
    expect(await run.request(`/oauth/callback?state=${state}`)).toBe(400);
    expect(await run.request(`/oauth/callback?code=one&code=two&state=${state}`)).toBe(400);
    expect(await run.request(`/oauth/callback${valid}`, run.host, "POST")).toBe(400);

    // The one admitted callback holds the exchange, so a second callback arrives after waiting-browser.
    const admitted = run.request(`/oauth/callback${valid}`);
    try {
      await run.waitForPhase("exchanging");
      expect(await run.request(`/oauth/callback${valid}`)).toBe(410);
    } finally {
      // A failed 410 assertion must not leave the pinned exchange parked.
      run.platform.release();
    }
    expect(await admitted).toBe(302);
    expect(await run.exitCode).toBe(0);
    expectProtocolLines(run);
  });
});
