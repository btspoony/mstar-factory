import { chmodSync, closeSync, mkdirSync, openSync, readdirSync, readSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateToken, tokenMatches } from "../../packages/hub/src/token.js";
import { authedRequest } from "./fixtures/http.js";
import { cleanupHubs, readToken, startServe } from "./fixtures/process.js";
import { makeRepo, type TempRepo } from "./fixtures/repo.js";

/** The token shape only: a captured output that matches it printed a bearer. */
const TOKEN_SHAPE = /[A-Za-z0-9_-]{43}/;

let temp: TempRepo | undefined;

afterEach(async (context) => {
  try {
    await cleanupHubs(context);
  } finally {
    await temp?.cleanup();
    temp = undefined;
  }
});

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

describe("startup", () => {
  it("makes the state private, publishes after bind, and leaves a running hub's token alone", async () => {
    const repo = makeRepo();
    temp = repo;
    // What an earlier run may have left behind: a shared directory and a readable token file.
    mkdirSync(repo.stateDir);
    chmodSync(repo.stateDir, 0o777);
    const stale = "stale-token-from-an-earlier-run";
    writeFileSync(join(repo.stateDir, "hub.token"), `${stale}\n`, { mode: 0o644 });
    // A descriptor an earlier reader may still hold on the permissive file.
    const staleFd = openSync(join(repo.stateDir, "hub.token"), "r");

    const a = await startServe(repo.stateDir);

    expect(modeOf(repo.stateDir)).toBe(0o700);
    expect(modeOf(join(repo.stateDir, "hub.token"))).toBe(0o600);
    const published = readToken(repo.stateDir);
    expect(tokenMatches(a.token, `Bearer ${published}`)).toBe(true);
    expect(tokenMatches(a.token, `Bearer ${stale}`)).toBe(false);

    // Publication wrote a fresh inode: the stale descriptor keeps the old bytes and never
    // yields the live bearer, and no staging file survives the rename.
    const buffer = Buffer.alloc(64);
    const read = readSync(staleFd, buffer, 0, buffer.length, 0);
    const staleBytes = buffer.subarray(0, read).toString("utf8").trim();
    closeSync(staleFd);
    expect(tokenMatches(a.token, `Bearer ${staleBytes}`)).toBe(false);
    expect(tokenMatches(stale, `Bearer ${staleBytes}`)).toBe(true);
    expect(readdirSync(repo.stateDir).filter((entry) => entry.startsWith("hub.token.new-"))).toEqual([]);

    // A second start on the occupied port: it must exit without touching A's published token.
    const beforeB = readToken(repo.stateDir);
    const failure = await startServe(repo.stateDir, { port: a.port }).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );
    expect(failure?.message).toContain("HUB_PORT_OCCUPIED");
    expect(/hub: listening/.test(failure?.message ?? "")).toBe(false);

    expect(tokenMatches(readToken(repo.stateDir), `Bearer ${beforeB}`)).toBe(true);
    const created = await authedRequest(
      `http://127.0.0.1:${a.port}`,
      "POST",
      "/factories",
      beforeB,
      { name: "after-b" },
    );
    expect(created.status).toBe(201);

    // The leak check reads the raw capture (boolean only); the printed text keeps its evidence.
    expect(a.leaksBearer()).toBe(false);
    expect(a.output()).toContain("hub: listening");
    expect(TOKEN_SHAPE.test(failure?.message ?? "")).toBe(false);

    a.stop("SIGTERM");
    expect(await a.exited).toEqual({ code: 0, signal: null });
    // Shutdown-time text is covered by the same pair: raw check, sanitized print.
    expect(a.leaksBearer()).toBe(false);
    expect(a.output()).toContain("hub: listening");
  });

  it("keeps a bearer out of the message a failed start reports", async () => {
    // A token-shaped value reaches the child's own refusal diagnostic; the fixture must redact it
    // before that text can be formatted by an assertion or printed by cleanup.
    const injected = generateToken();

    const failure = await startServe(`relative/${injected}`).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );
    const message = failure?.message ?? "";

    // The diagnostic itself is preserved; only the bearer-shaped value is gone.
    expect(message).toContain("HUB_STATE_DIR_INVALID");
    expect(TOKEN_SHAPE.test(message)).toBe(false);
    expect(message.includes(injected)).toBe(false);
  });

  it("keeps an injected bearer out of the diagnostic a leaked hub prints", async (context) => {
    const repo = makeRepo();
    temp = repo;
    // The ready line echoes the state directory, so a bearer-shaped name is a real leak path.
    const injected = generateToken();
    const stateDir = join(repo.root, `state-${injected}`);
    mkdirSync(stateDir);

    const hub = await startServe(stateDir);
    // Premise: the raw capture really does hold the value being checked for.
    expect(hub.leaksBearer()).toBe(true);

    const printed: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
    try {
      // A stopped child is a leak: cleanup kills it and prints what it captured.
      process.kill(hub.pid, "SIGSTOP");
      await expect(cleanupHubs(context)).rejects.toThrow(/still running/);
    } finally {
      spy.mockRestore();
    }

    const log = printed.join("\n");
    // The cleanup diagnostic keeps its evidence and drops the bearer.
    expect(log).toContain("hub: listening");
    expect(TOKEN_SHAPE.test(log)).toBe(false);
    expect(log.includes(injected)).toBe(false);
  });
});
