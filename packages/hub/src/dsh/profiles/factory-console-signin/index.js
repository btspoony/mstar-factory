// Console sign-in plug-in: relays dsh's AccountUpdate stream on stdout and exits by attempt phase.
// It imports no dsh package; dsh is reached only through the injected services.
import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

export const name = "@mstar-factory/dsh-console-signin";
export const inject = ["deepseekAccount", "webServer"];

const PREFIX = "[factory-console-signin]";
const TERMINAL_PHASES = new Set(["succeeded", "cancelled", "expired", "failed"]);
const EXIT_CODES = { cancelled: 2, expired: 3, failed: 4 };

// Test seam: the profile's stdin/stdout/stderr, replaceable without a child process.
export const internals = {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
};

function write(stream, text) {
  return new Promise((resolve) => stream.write(text, () => resolve()));
}

export function apply(ctx) {
  const account = ctx.deepseekAccount;
  const origin = ctx.webServer.getOrigin();
  const client = {
    version,
    locale: "en_US",
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  };

  let attemptId;
  let started = false;
  let finished = false;
  let terminal = false;
  let ended = false;
  let listening = true;
  let buffer = "";
  let controller;
  let writes = Promise.resolve();
  let queue = Promise.resolve();

  const diagnostic = (message) => write(internals.stderr, `${PREFIX} ${message}\n`);

  const stopStdin = () => {
    if (!listening) return;
    listening = false;
    internals.stdin.removeListener("data", onData);
    internals.stdin.removeListener("end", onEnd);
    internals.stdin.removeListener("close", onEnd);
    internals.stdin.pause?.();
  };

  // The exit is claimed before any I/O, so a concurrent terminal update cannot replace it.
  const finish = async (code, message) => {
    if (finished) return;
    finished = true;
    controller?.abort();
    stopStdin();
    if (message !== undefined) await diagnostic(message);
    // A forced exit discards pending pipe writes, so the last line's callback comes first.
    await writes;
    ctx.appExit(code);
  };

  const enqueue = (handler) => {
    // A rejected service call exits 1 with a prefixed line, and the chain stays usable for cleanup.
    queue = queue.then(handler).catch(() => finish(1, "service call failed"));
  };

  const relay = async () => {
    controller = new AbortController();
    let phase;
    let id;
    try {
      for await (const update of account.watch(controller.signal)) {
        phase = update?.state?.attempt?.phase;
        id = update?.state?.attempt?.id;
        // A terminal update is known before its write flushes, so a cancel or EOF that arrives
        // while the last line is in flight is never forwarded to dsh.
        if (TERMINAL_PHASES.has(phase)) terminal = true;
        writes = writes.then(() => write(internals.stdout, `${JSON.stringify(update)}\n`));
        await writes;
        if (terminal) break;
      }
    } catch {
      if (finished) return;
      if (!terminal) {
        await finish(1, "watch failed");
        return;
      }
    }
    if (!terminal) await finish(5);
    else if (phase === "succeeded") await finish(id === attemptId ? 0 : 5);
    else await finish(EXIT_CODES[phase] ?? 5);
  };

  const start = async () => {
    if (started) return;
    started = true;
    const view = await account.startSignIn(client, origin, "desktop");
    attemptId = view?.attempt?.id;
    void relay();
  };

  const cancel = async (frame) => {
    // A terminal update already decides the exit; a late cancel must not reach dsh or replace it.
    if (finished || terminal) return;
    const id = frame.slice("cancel ".length).trim();
    if (attemptId === undefined || id !== attemptId) {
      await diagnostic("ignored cancel for another attempt");
      return;
    }
    await account.cancelSignIn(id);
  };

  const eof = async () => {
    // Same rule for EOF: after a terminal update there is no attempt left to cancel.
    if (finished || terminal) return;
    if (attemptId === undefined) {
      await finish(5, "stdin ended before start");
      return;
    }
    await account.cancelSignIn(attemptId);
  };

  const handleFrame = async (frame) => {
    if (finished) return;
    if (frame === "start") {
      await start();
      return;
    }
    if (frame.startsWith("cancel ")) {
      await cancel(frame);
      return;
    }
    await finish(5, "unknown trigger line, exiting 5");
  };

  const onData = (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      let frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (frame.endsWith("\r")) frame = frame.slice(0, -1);
      enqueue(() => handleFrame(frame));
    }
  };

  function onEnd() {
    if (ended) return;
    ended = true;
    buffer = ""; // A partial final frame is not a command.
    enqueue(eof);
  }

  internals.stdin.setEncoding?.("utf8");
  internals.stdin.on("data", onData);
  internals.stdin.on("end", onEnd);
  internals.stdin.on("close", onEnd);
}
