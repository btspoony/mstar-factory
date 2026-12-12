import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listPendingIntents, recordIntent, type IntentRecord } from "./intent-log.js";
import {
  resolveFactoryRuntimeContext,
  type FactoryRuntimeContext,
} from "./factory-runtime-context.js";
import { openFactoryNotepad, type FactoryNotepadOwner } from "./factory-notepad.js";
import { openStore } from "./store-runtime.js";

const OWNER_URL = new URL("./factory-notepad.ts", import.meta.url).href;
const INTENT_URL = new URL("./intent-log.ts", import.meta.url).href;
const STORE_URL = new URL("./store-runtime.ts", import.meta.url).href;

const dirs: string[] = [];
const owners: FactoryNotepadOwner[] = [];
const children: ChildProcess[] = [];

function newDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function contextFor(stateDir: string, factoryId = "factory-1"): FactoryRuntimeContext {
  const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId });
  if (!resolved.ok) throw new Error(resolved.error.message);
  return resolved.value;
}

/** Opens through the process registry and tracks the owner for cleanup. */
function open(context: FactoryRuntimeContext): FactoryNotepadOwner {
  const owner = openFactoryNotepad(context, openStore);
  owners.push(owner);
  return owner;
}

function toolIntent(idempotencyKey: string) {
  return {
    cellId: null,
    intentType: "tool_call" as const,
    resourceRef: "tool:fixture",
    idempotencyKey,
  };
}

// Cross-process behavior is measured against the real platform clock: a fake timer cannot drive
// another OS process, so the fixture polls are genuine (short) waits.
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface ChildRun {
  readonly child: ChildProcess;
  readonly stdout: string[];
  readonly done: Promise<void>;
}

function startChild(script: string, args: readonly string[]): ChildRun {
  const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const stdout: string[] = [];
  let buffer = "";
  const out = child.stdout;
  if (out !== null) {
    out.setEncoding("utf8");
    out.on("data", (chunk: string) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        stdout.push(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
    });
  }
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => {
      if (buffer.length > 0) stdout.push(buffer);
      resolve();
    });
  });
  return { child, stdout, done };
}

async function waitForLine(run: ChildRun, line: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (run.stdout.includes(line)) return;
    await sleep(20);
  }
  throw new Error(`the fixture child never printed ${JSON.stringify(line)}`);
}

async function writeScript(source: string): Promise<string> {
  const path = join(newDir("mstar-notepad-fixture-"), "child.mjs");
  writeFileSync(path, source);
  return path;
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  for (const owner of owners.splice(0)) owner.close();
  await Promise.all(
    dirs.splice(0).map(async (dir) => {
      rmSync(dir, { recursive: true, force: true });
    }),
  );
});

describe("openFactoryNotepad", () => {
  it("returns one owner per process and factory", () => {
    const context = contextFor(newDir("mstar-notepad-"));

    expect(open(context)).toBe(open(context));
  });

  it("keeps distinct factories on distinct owners and files", () => {
    const stateDir = newDir("mstar-notepad-");
    const first = open(contextFor(stateDir, "factory-a"));
    const second = open(contextFor(stateDir, "factory-b"));

    expect(first).not.toBe(second);
    expect(first.factoryDir).not.toBe(second.factoryDir);
    expect(first.db.path).not.toBe(second.db.path);
  });

  it("opens <factoryDir>/notepad.sqlite and no hub-state file", () => {
    const context = contextFor(newDir("mstar-notepad-"));
    const owner = open(context);

    expect(owner.db.path).toBe(join(context.factoryDir, "notepad.sqlite"));
    expect(recordIntent(owner.db, toolIntent("key-1")).ok).toBe(true);

    owner.close();
    expect(existsSync(join(context.factoryDir, "notepad.sqlite"))).toBe(true);
    expect(readdirSync(context.factoryDir).sort()).toEqual(["notepad.sqlite"]);
  });

  it("refuses a notepad file symlinked into another factory", () => {
    const stateDir = newDir("mstar-notepad-");
    const alpha = contextFor(stateDir, "factory-a");
    const beta = contextFor(stateDir, "factory-b");
    const betaOwner = open(beta);
    expect(recordIntent(betaOwner.db, toolIntent("beta-key")).ok).toBe(true);
    betaOwner.close();

    symlinkSync(join(beta.factoryDir, "notepad.sqlite"), join(alpha.factoryDir, "notepad.sqlite"));

    expect(() => openFactoryNotepad(alpha, openStore)).toThrow(/FACTORY_NOTEPAD_UNSAFE/);

    // The redirect target keeps only its own record: nothing was opened through alpha.
    const reopened = open(beta);
    expect(listPendingIntents(reopened.db).map((row) => row.idempotencyKey)).toEqual(["beta-key"]);
  });

  it("refuses a directory at the notepad path", () => {
    const context = contextFor(newDir("mstar-notepad-"));
    mkdirSync(join(context.factoryDir, "notepad.sqlite"));

    expect(() => openFactoryNotepad(context, openStore)).toThrow(/FACTORY_NOTEPAD_UNSAFE/);
  });

  it("refuses a closed owner and reopens the same file as a new owner", () => {
    const context = contextFor(newDir("mstar-notepad-"));
    const first = open(context);

    first.close();
    expect(first.closed).toBe(true);
    expect(() => first.db).toThrow(/FACTORY_NOTEPAD_CLOSED/);
    first.close();

    const second = open(context);
    expect(Object.is(second, first)).toBe(false);
    expect(second.closed).toBe(false);
    expect(recordIntent(second.db, toolIntent("key-1")).ok).toBe(true);
  });

  it("preserves pending intents across close and reopen", () => {
    const context = contextFor(newDir("mstar-notepad-"));
    const first = open(context);
    const recorded = recordIntent(first.db, toolIntent("key-keep"));
    expect(recorded.ok).toBe(true);
    if (!recorded.ok) return;
    const intentId = recorded.value.intent.intentId;
    first.close();

    const reopened = open(context);

    expect(listPendingIntents(reopened.db).map((row) => row.intentId)).toEqual([intentId]);
  });
});

describe("two-process notepad contention", () => {
  it(
    "records one winner when two processes race the same intent key",
    async () => {
      const context = contextFor(newDir("mstar-notepad-"));
      // Create the WAL schema before the race so both children open an existing file.
      open(context).close();
      const barrier = join(newDir("mstar-notepad-barrier-"), "go");
      const script = await writeScript(`
import { existsSync } from "node:fs";
import { openStore } from ${JSON.stringify(STORE_URL)};
import { openFactoryNotepad } from ${JSON.stringify(OWNER_URL)};
import { recordIntent } from ${JSON.stringify(INTENT_URL)};
const [factoryDir, key, barrierPath] = process.argv.slice(2);
const owner = openFactoryNotepad({ factoryId: "factory-1", factoryDir }, openStore);
process.stdout.write("ready\\n");
while (!existsSync(barrierPath)) await new Promise((resolve) => setTimeout(resolve, 5));
const result = recordIntent(owner.db, { cellId: null, intentType: "tool_call", resourceRef: "tool:fixture", idempotencyKey: key });
process.stdout.write("result: " + (result.ok ? result.value.outcome : result.error.code) + "\\n");
owner.close();
`);

      const left = startChild(script, [context.factoryDir, "shared-key", barrier]);
      const right = startChild(script, [context.factoryDir, "shared-key", barrier]);
      await Promise.all([waitForLine(left, "ready"), waitForLine(right, "ready")]);
      writeFileSync(barrier, "");
      await Promise.all([left.done, right.done]);

      const outcomes = [left, right]
        .flatMap((run) => run.stdout.filter((line) => line.startsWith("result: ")))
        .map((line) => line.slice("result: ".length))
        .sort();
      expect(outcomes).toEqual(["duplicate", "recorded"]);

      const owner = open(context);
      expect(listPendingIntents(owner.db)).toHaveLength(1);
    },
    20_000,
  );

  it(
    "keeps a committed intent across a crashed process and reopen",
    async () => {
      const context = contextFor(newDir("mstar-notepad-"));
      open(context).close();
      const script = await writeScript(`
import { openStore } from ${JSON.stringify(STORE_URL)};
import { openFactoryNotepad } from ${JSON.stringify(OWNER_URL)};
import { recordIntent } from ${JSON.stringify(INTENT_URL)};
const [factoryDir, key] = process.argv.slice(2);
const owner = openFactoryNotepad({ factoryId: "factory-1", factoryDir }, openStore);
const result = recordIntent(owner.db, { cellId: null, intentType: "tool_call", resourceRef: "tool:fixture", idempotencyKey: key });
if (!result.ok) process.exit(2);
process.kill(process.pid, "SIGKILL");
`);

      const run = startChild(script, [context.factoryDir, "crash-key"]);
      await run.done;
      expect(run.child.signalCode).toBe("SIGKILL");

      const reopened = open(context);
      const pending: readonly IntentRecord[] = listPendingIntents(reopened.db);
      expect(pending.map((row) => row.idempotencyKey)).toEqual(["crash-key"]);
    },
    20_000,
  );

  it(
    "fails a write with the 5-second busy bound and recovers after the holder dies",
    async () => {
      const context = contextFor(newDir("mstar-notepad-"));
      const owner = open(context);
      const script = await writeScript(`
import { openStore } from ${JSON.stringify(STORE_URL)};
import { openFactoryNotepad } from ${JSON.stringify(OWNER_URL)};
const [factoryDir] = process.argv.slice(2);
const holder = openFactoryNotepad({ factoryId: "factory-1", factoryDir }, openStore);
holder.db.connection.exec("BEGIN IMMEDIATE");
process.stdout.write("locked\\n");
setTimeout(() => {}, 60_000);
`);

      const holder = startChild(script, [context.factoryDir]);
      await waitForLine(holder, "locked");

      let failure: unknown;
      const started = Date.now();
      try {
        recordIntent(owner.db, toolIntent("busy-key"));
      } catch (cause) {
        failure = cause;
      }
      const elapsed = Date.now() - started;

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/database is locked|SQLITE_BUSY/);
      expect(elapsed).toBeGreaterThanOrEqual(4_500);
      expect(listPendingIntents(owner.db)).toEqual([]);

      holder.child.kill("SIGKILL");
      await holder.done;

      let recorded = false;
      for (let attempt = 0; attempt < 100 && !recorded; attempt += 1) {
        try {
          recorded = recordIntent(owner.db, toolIntent("busy-key")).ok;
        } catch {
          await sleep(20);
        }
      }
      expect(recorded).toBe(true);
      expect(listPendingIntents(owner.db)).toHaveLength(1);
    },
    30_000,
  );
});
