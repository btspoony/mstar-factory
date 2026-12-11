// The `mstar-proc` supervision and channel surface through the real bridge,
// against the crate's fixture executables. This is P42's primitive evidence:
// the typed `packages/hub/src/dsh/process.ts` wrapper and every caller arrive
// in P43.
import { expect, test } from "nsh/test";
import { nativeModule } from "nsh";

/** What the nshm exposes; the typed TS wrapper is P43's. */
interface ProcBinding {
  launch(request: string): Promise<string>;
  collect(handle: string): Promise<string>;
  read(handle: string, options?: string | null): Promise<string>;
  writeStdin(handle: string, text: string): Promise<string>;
  endStdin(handle: string): Promise<string>;
  exited(handle: string): Promise<string>;
  terminate(handle: string, signal?: string | null): Promise<string>;
  treeState(pgid: number): Promise<string>;
  awaitTreeGone(pgid: number, options?: string | null): Promise<string>;
  terminateAndReclaim(handle: string): Promise<string>;
  awaitExit(handle: string, wait: string): Promise<string>;
  exec(request: string): Promise<string>;
  pid(): Promise<string>;
  nowNs(): Promise<string>;
  cwd(): Promise<string>;
  channelRead(handle: string, timeoutMs?: number | null): Promise<string>;
  channelWrite(handle: string, text: string): Promise<string>;
}

interface Launched {
  readonly status: "launched";
  readonly handle: string;
  readonly pid: number;
  readonly channel?: string;
}

interface Refused {
  readonly status: "refused";
  readonly code: string;
  readonly reason: string;
}

const proc: ProcBinding = nativeModule<{ Proc: ProcBinding }>("mstar-proc").Proc;

let base: string | null = null;

/** The fixture executables live with the crate; the host's cwd is the app dir. */
async function fixture(name: string): Promise<string> {
  if (base === null) base = parse<{ cwd: string }>(await proc.cwd()).cwd;
  return `${base}/ext/mstar-proc/tests/fixtures/${name}`;
}

function parse<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

/** A second call must answer while another is pending; this fails the probe if the bridge serializes. */
async function within<T>(label: string, promise: Promise<T>, ms: number): Promise<T> {
  let fail: (reason: Error) => void = () => undefined;
  const timeout = new Promise<never>((_, reject) => {
    fail = reject;
  });
  const timer = setTimeout(() => fail(new Error(`${label} did not answer within ${ms} ms`)), ms);
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function launch(request: Record<string, unknown>): Promise<Launched> {
  const answer = parse<Launched | Refused>(await proc.launch(JSON.stringify(request)));
  if (answer.status !== "launched") throw new Error(`launch refused: ${JSON.stringify(answer)}`);
  return answer;
}

test("a child launches with an explicit environment and collects", async () => {
  const launched = await launch({
    command: await fixture("env-echo.sh"),
    env: { A: "1", B: "2" },
    deadlineMs: 10_000,
  });
  const collected = parse<{
    exit: { code: number | null; signal: string | null };
    stdout: string;
  }>(await proc.collect(launched.handle));
  expect(collected.exit).toEqual({ code: 0, signal: null });
  expect(collected.stdout.split("\n").slice(0, 3)).toEqual(["A=1", "B=2", "HOME=<unset>"]);
});

test("a mid-flight termination is observed by treeState", async () => {
  const launched = await launch({ command: await fixture("sleep-30.sh"), deadlineMs: 20_000 });
  expect(parse<{ state: string }>(await proc.treeState(launched.pid)).state).toBe("alive");
  expect(parse(await proc.terminate(launched.handle, "SIGKILL"))).toEqual({});
  expect(parse<{ state: string }>(await proc.awaitTreeGone(launched.pid)).state).toBe("gone");
  expect(
    parse<{ code: number | null; signal: string | null }>(await proc.exited(launched.handle)).signal,
  ).toBe("SIGKILL");
});

test("stdin writes and end answer while a collection is pending", async () => {
  const launched = await launch({
    command: await fixture("stdin-echo.sh"),
    stdin: true,
    deadlineMs: 20_000,
  });
  let settled = false;
  const pending = proc.collect(launched.handle).then((raw) => {
    settled = true;
    return raw;
  });
  await within("writeStdin", proc.writeStdin(launched.handle, "hello\n"), 2_000);
  expect(settled).toBe(false);
  await within("endStdin", proc.endStdin(launched.handle), 2_000);
  const collected = parse<{ stdout: string; exit: { code: number | null } }>(await pending);
  expect(collected.stdout.includes("hello")).toBe(true);
  expect(collected.exit.code).toBe(0);
});

test("IPC-2: one channel frame crosses each way through the bridge", async () => {
  const launched = await launch({
    command: await fixture("channel-echo.sh"),
    channel: true,
    deadlineMs: 10_000,
  });
  const channel = launched.channel;
  if (channel === undefined) throw new Error("launch answered no channel handle");
  expect(parse(await proc.channelWrite(channel, "ping"))).toEqual({});
  expect(parse<{ text: string }>(await proc.channelRead(channel, 5_000))).toEqual({ text: "ping" });
  await within("exited", proc.exited(launched.handle), 10_000);
});

test("P1: 64 MiB of stdout crosses the bridge in one collect answer", async () => {
  const launched = await launch({
    command: await fixture("giant.sh"),
    deadlineMs: 120_000,
    limits: { stdoutBytes: 64 * 1024 * 1024, stderrBytes: 64 * 1024, stderrMode: "tail" },
  });
  const collected = parse<{
    exit: { code: number | null };
    stdout: string;
    stdoutOversized: boolean;
  }>(await within("collect", proc.collect(launched.handle), 120_000));
  expect(collected.stdoutOversized).toBe(false);
  expect(collected.stdout.length).toBe(64 * 1024 * 1024);
  expect(collected.exit.code).toBe(0);
});

test("P2: collect stays pending while writeStdin and terminate answer", async () => {
  const launched = await launch({
    command: await fixture("sleep-30.sh"),
    stdin: true,
    deadlineMs: 20_000,
  });
  let settled = false;
  const pending = proc.collect(launched.handle).then((raw) => {
    settled = true;
    return raw;
  });
  await proc.pid();
  expect(settled).toBe(false);
  expect(
    parse<{ written: number }>(await within("writeStdin", proc.writeStdin(launched.handle, "x"), 2_000))
      .written,
  ).toBe(1);
  expect(settled).toBe(false);
  expect(parse(await within("terminate", proc.terminate(launched.handle, "SIGKILL"), 2_000))).toEqual(
    {},
  );
  const collected = parse<{ exit: { signal: string | null } }>(
    await within("collect", pending, 10_000),
  );
  expect(collected.exit.signal).toBe("SIGKILL");
});

test("channelRead with a zero timeout drains a waiting frame", async () => {
  const launched = await launch({
    command: await fixture("channel-greet.sh"),
    channel: true,
    deadlineMs: 15_000,
  });
  const channel = launched.channel;
  if (channel === undefined) throw new Error("launch answered no channel handle");
  expect(parse<{ text: string }>(await proc.channelRead(channel, 5_000))).toEqual({ text: "one" });
  expect(parse<{ text: string }>(await proc.channelRead(channel, 0))).toEqual({ text: "two" });
  expect(parse(await proc.channelRead(channel, 0))).toEqual({ timeout: true });
  await proc.terminate(launched.handle, "SIGKILL");
});
