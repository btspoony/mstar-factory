import { err, ok, type Result } from "../domain/errors.js";
import type { ForemanPort } from "./foreman.js";
import type { HarnessPort } from "./harness.js";
import type { MindcorePort } from "./mindcore.js";

export interface FakePort<T> {
  readonly port: T;
  readonly calls: ReadonlyArray<unknown>;
  /** Fails the next call only; afterwards the fake answers `ok` again. */
  failWith(message: string, details?: Record<string, unknown>): void;
}

interface Failure {
  readonly message: string;
  readonly details: Record<string, unknown>;
}

function failureRecorder(name: string): {
  calls: unknown[];
  failWith(message: string, details?: Record<string, unknown>): void;
  take<V>(value: V): Result<V>;
} {
  const calls: unknown[] = [];
  let failure: Failure | undefined;
  return {
    calls,
    failWith(message, details) {
      failure = { message, details: details ?? {} };
    },
    take<V>(value: V): Result<V> {
      if (failure === undefined) return ok(value);
      const { message, details } = failure;
      failure = undefined;
      return err("PORT_FAILURE", message, { port: name, ...details });
    },
  };
}

export function fakeMindcore(): FakePort<MindcorePort> {
  const recorder = failureRecorder("mindcore");
  return {
    port: {
      putCharter(input) {
        recorder.calls.push(input);
        return Promise.resolve(recorder.take(undefined));
      },
    },
    get calls() {
      return recorder.calls;
    },
    failWith: recorder.failWith,
  };
}

export function fakeForeman(): FakePort<ForemanPort> {
  const recorder = failureRecorder("foreman");
  let turn = 0;
  return {
    port: {
      runTurn(input) {
        recorder.calls.push(input);
        turn += 1;
        return Promise.resolve(recorder.take({ turn }));
      },
    },
    get calls() {
      return recorder.calls;
    },
    failWith: recorder.failWith,
  };
}

export function fakeHarness(): FakePort<HarnessPort> {
  const recorder = failureRecorder("harness");
  return {
    port: {
      runCell(input) {
        recorder.calls.push(input);
        return Promise.resolve(recorder.take({ exitCode: 0 }));
      },
    },
    get calls() {
      return recorder.calls;
    },
    failWith: recorder.failWith,
  };
}
