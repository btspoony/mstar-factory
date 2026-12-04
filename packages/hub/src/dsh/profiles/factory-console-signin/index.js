// Console sign-in plug-in: relays dsh's AccountUpdate stream on stdout and exits by attempt phase.
// It imports no dsh package; dsh is reached only through the injected services.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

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
  let controller;
  let writes = Promise.resolve();
  let queue = Promise.resolve();
  let rl;

  const diagnostic = (message) => write(internals.stderr, `${PREFIX} ${message}\n`);

  const finish = async (code) => {
    if (finished) return;
    finished = true;
    controller?.abort();
    rl.close();
    // A forced exit discards pending pipe writes, so the last line's callback comes first.
    await writes;
    ctx.appExit(code);
  };

  const relay = async () => {
    controller = new AbortController();
    let phase;
    let id;
    try {
      for await (const update of account.watch(controller.signal)) {
        phase = update?.state?.attempt?.phase;
        id = update?.state?.attempt?.id;
        writes = writes.then(() => write(internals.stdout, `${JSON.stringify(update)}\n`));
        await writes;
        if (TERMINAL_PHASES.has(phase)) {
          terminal = true;
          break;
        }
      }
    } catch (error) {
      if (!terminal) throw error;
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

  const cancel = async (line) => {
    const id = line.slice("cancel ".length).trim();
    if (attemptId === undefined || id !== attemptId) {
      await diagnostic("ignored cancel for another attempt");
      return;
    }
    await account.cancelSignIn(id);
  };

  const eof = async () => {
    if (finished) return;
    if (attemptId === undefined) {
      await diagnostic("stdin ended before start");
      await finish(5);
      return;
    }
    await account.cancelSignIn(attemptId);
  };

  const handleLine = async (text) => {
    if (finished) return;
    if (text === "start") {
      await start();
      return;
    }
    if (text.startsWith("cancel ")) {
      await cancel(text);
      return;
    }
    await diagnostic("unknown trigger line, exiting 5");
    await finish(5);
  };

  rl = createInterface({ input: internals.stdin, crlfDelay: Infinity });
  rl.on("line", (text) => {
    queue = queue.then(() => handleLine(text));
  });
  rl.on("close", () => {
    queue = queue.then(() => eof());
  });
}
