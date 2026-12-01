import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateToken, tokenMatches } from "../../packages/hub/src/token.js";
import { authedRequest } from "./fixtures/http.js";
import { cleanupHubs, readToken, startHub } from "./fixtures/process.js";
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

    const a = await startHub(repo.stateDir);

    expect(modeOf(repo.stateDir)).toBe(0o700);
    expect(modeOf(join(repo.stateDir, "hub.token"))).toBe(0o600);
    const published = readToken(repo.stateDir);
    expect(tokenMatches(a.token, `Bearer ${published}`)).toBe(true);
    expect(tokenMatches(a.token, `Bearer ${stale}`)).toBe(false);

    // A second start on the occupied port: it must exit without touching A's published token.
    const beforeB = readToken(repo.stateDir);
    const failure = await startHub(repo.stateDir, { port: a.port }).then(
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

    // Neither process printed anything token-shaped, and the non-secret evidence survives.
    expect(a.output()).toContain("hub: listening");
    expect(a.output().includes(a.token)).toBe(false);
    expect(TOKEN_SHAPE.test(a.output())).toBe(false);
    expect(TOKEN_SHAPE.test(failure?.message ?? "")).toBe(false);

    a.stop("SIGTERM");
    expect(await a.exited).toEqual({ code: 0, signal: null });
    // Cleanup reads the output after shutdown: the same accessor sanitizes that text too.
    expect(a.output()).toContain("hub: listening");
    expect(TOKEN_SHAPE.test(a.output())).toBe(false);
  });

  it("keeps a bearer out of the message a failed start reports", async () => {
    // A token-shaped value reaches the child's own refusal diagnostic; the fixture must redact it
    // before that text can be formatted by an assertion or printed by cleanup.
    const injected = generateToken();

    const failure = await startHub(`relative/${injected}`).then(
      () => undefined,
      (cause: unknown) => cause as Error,
    );
    const message = failure?.message ?? "";

    // The diagnostic itself is preserved; only the bearer-shaped value is gone.
    expect(message).toContain("HUB_STATE_DIR_INVALID");
    expect(TOKEN_SHAPE.test(message)).toBe(false);
    expect(message.includes(injected)).toBe(false);
  });
});
