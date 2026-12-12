import { expect, test } from "nsh/test";
import {
  createHostProofRunner,
  redactHostText,
  type HostProofEnvelope,
  type HostProofSettlement,
} from "./host-proof";

const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

function manualSchedule() {
  let fire = () => {};
  let cancelled = false;
  const schedule = (onFire: () => void) => {
    fire = onFire;
    return () => {
      cancelled = true;
    };
  };
  return { schedule, fire: () => fire(), cancelled: () => cancelled };
}

function envelopeOf(settlement: HostProofSettlement<unknown>): HostProofEnvelope<unknown> {
  if (!settlement.published) {
    throw new Error(`attempt ${settlement.attemptId} was not published (${settlement.code})`);
  }
  return settlement.envelope;
}

test("publishes a verified envelope with the attempt and cycle it belongs to", async () => {
  const seen: unknown[] = [];
  const runner = createHostProofRunner(
    (request) => {
      seen.push(request);
      return Promise.resolve({
        outcome: "verified",
        code: null,
        summary: "node 24.1.0",
        payload: { version: "24.1.0" },
      });
    },
    { cycleId: "cycle-1", schedule: manualSchedule().schedule },
  );
  const envelope = envelopeOf(await runner.run({ check: "node" }));
  expect(seen).toEqual([{ check: "node", cycleId: "cycle-1", attemptId: 1 }]);
  expect(envelope.outcome).toBe("verified");
  expect(envelope.code).toBeNull();
  expect(envelope.attemptId).toBe(1);
  expect(envelope.cycleId).toBe("cycle-1");
  expect(envelope.summary).toBe("node 24.1.0");
  expect(envelope.payload).toEqual({ version: "24.1.0" });
  expect(typeof envelope.observedAt).toBe("number");
  expect(runner.current()).toBe(envelope);
});

test("accepts the JSON string a native bridge answers", async () => {
  const runner = createHostProofRunner(
    () =>
      Promise.resolve(
        JSON.stringify({ outcome: "missing", code: "MISSING_TOOL", summary: "node not on the host path" }),
      ),
    { schedule: manualSchedule().schedule },
  );
  const envelope = envelopeOf(await runner.run({ check: "node" }));
  expect(envelope.outcome).toBe("missing");
  expect(envelope.code).toBe("MISSING_TOOL");
});

test("keeps missing, incompatible and unverified distinct", async () => {
  const run = async (answer: unknown) =>
    envelopeOf(
      await createHostProofRunner(() => Promise.resolve(answer), {
        schedule: manualSchedule().schedule,
      }).run({ check: "node" }),
    );
  const missing = await run({ outcome: "missing", code: "MISSING_TOOL", summary: "no node" });
  const incompatible = await run({ outcome: "incompatible", code: "VERSION_MISMATCH", summary: "node 18" });
  const unverified = await run(undefined);
  expect([missing.outcome, incompatible.outcome, unverified.outcome]).toEqual([
    "missing",
    "incompatible",
    "unverified",
  ]);
  expect([missing.code, incompatible.code, unverified.code]).toEqual([
    "MISSING_TOOL",
    "VERSION_MISMATCH",
    "MALFORMED_RESPONSE",
  ]);
});

test("accepts only the reason codes the transport's outcome may claim", async () => {
  const run = async (answer: unknown) =>
    envelopeOf(
      await createHostProofRunner(() => Promise.resolve(answer), {
        schedule: manualSchedule().schedule,
      }).run({ check: "node" }),
    );
  for (const answer of [
    { outcome: "missing", code: "STOPPED_BY_USER", summary: "stopped?" },
    { outcome: "missing", code: "TIMEOUT", summary: "timed out?" },
    { outcome: "missing", code: "VERSION_MISMATCH", summary: "wrong reason" },
    { outcome: "missing", summary: "no reason" },
    { outcome: "incompatible", code: "MISSING_TOOL", summary: "wrong reason" },
    { outcome: "incompatible", summary: "no reason" },
  ]) {
    const envelope = await run(answer);
    expect(envelope.outcome).toBe("unverified");
    expect(envelope.code).toBe("MALFORMED_RESPONSE");
  }

  const verified = await run({ outcome: "verified", code: null, summary: "node 24" });
  expect(verified.outcome).toBe("verified");
  expect(verified.code).toBeNull();

  // A verified reply that names a reason contradicts itself: fail closed.
  const contradictory = await run({ outcome: "verified", code: "VERSION_MISMATCH", summary: "node 24" });
  expect(contradictory.outcome).toBe("unverified");
  expect(contradictory.code).toBe("MALFORMED_RESPONSE");
});

test("keeps a failed or unreadable transport answer unverified", async () => {
  const schedule = () => manualSchedule().schedule;
  const thrown = envelopeOf(
    await createHostProofRunner(() => Promise.reject(new Error("bridge refused: token=abcdefgh12345")), {
      schedule: schedule(),
    }).run({ check: "node" }),
  );
  expect(thrown.outcome).toBe("unverified");
  expect(thrown.code).toBe("HOST_PATH_UNAVAILABLE");
  expect(thrown.summary).not.toContain("abcdefgh12345");
  expect(thrown.summary).toContain("token=[redacted]");

  const syncThrow = envelopeOf(
    await createHostProofRunner(
      () => {
        throw new Error("no bridge");
      },
      { schedule: schedule() },
    ).run({ check: "node" }),
  );
  expect(syncThrow.outcome).toBe("unverified");
  expect(syncThrow.code).toBe("HOST_PATH_UNAVAILABLE");

  for (const answer of [undefined, null, "not json", 42, [], {}, { outcome: "unverified", summary: "x" }]) {
    const envelope = envelopeOf(
      await createHostProofRunner(() => Promise.resolve(answer), { schedule: schedule() }).run({
        check: "node",
      }),
    );
    expect(envelope.outcome).toBe("unverified");
    expect(envelope.code).toBe("MALFORMED_RESPONSE");
  }
});

test("times out at the deadline and ignores an answer that arrives late", async () => {
  const clock = manualSchedule();
  const seen: { signal?: AbortSignal } = {};
  let late = (_value: unknown) => {};
  const runner = createHostProofRunner(
    (_request, signal) => {
      seen.signal = signal;
      return new Promise<unknown>((resolve) => {
        late = resolve;
      });
    },
    { deadlineMs: 10, schedule: clock.schedule },
  );
  const pending = runner.run({ check: "node" });
  clock.fire();
  const envelope = envelopeOf(await pending);
  expect(envelope.outcome).toBe("unverified");
  expect(envelope.code).toBe("TIMEOUT");
  expect(clock.cancelled()).toBe(true);
  expect(seen.signal?.aborted).toBe(true);

  late({ outcome: "verified", code: null, summary: "late node" });
  await settle();
  expect(runner.current()).toBe(envelope);
});

test("stops mid-flight without claiming the host reclaimed anything", async () => {
  const clock = manualSchedule();
  const seen: { signal?: AbortSignal } = {};
  let late = (_value: unknown) => {};
  const runner = createHostProofRunner(
    (_request, signal) => {
      seen.signal = signal;
      return new Promise<unknown>((resolve) => {
        late = resolve;
      });
    },
    { schedule: clock.schedule },
  );
  const pending = runner.run({ check: "dsh" });
  const stopped = runner.stop();
  expect(stopped?.outcome).toBe("stopped");
  expect(stopped?.code).toBe("STOPPED_BY_USER");
  expect(stopped?.payload).toBeUndefined();
  const summary = stopped?.summary ?? "";
  expect(/(kill|terminat|reclaim|exited)/i.test(summary)).toBe(false);
  expect(envelopeOf(await pending)).toBe(stopped);
  expect(clock.cancelled()).toBe(true);
  expect(seen.signal?.aborted).toBe(true);

  late({ outcome: "verified", code: null, summary: "late node" });
  await settle();
  expect(runner.current()?.outcome).toBe("stopped");
  expect(runner.stop()).toBeNull();
});

test("drops a superseded attempt and lets no late answer override the retry", async () => {
  const replies: ((value: unknown) => void)[] = [];
  const runner = createHostProofRunner(
    () =>
      new Promise<unknown>((resolve) => {
        replies.push(resolve);
      }),
    { schedule: manualSchedule().schedule },
  );
  const first = runner.run({ check: "node" });
  const second = runner.run({ check: "node" });
  expect(await first).toEqual({ published: false, attemptId: 1, code: "STALE_ATTEMPT" });

  replies[0]?.({ outcome: "verified", code: null, summary: "stale node" });
  await settle();
  expect(runner.current()).toBeNull();

  replies[1]?.({ outcome: "verified", code: null, summary: "fresh node" });
  const live = envelopeOf(await second);
  expect(live.attemptId).toBe(2);
  expect(live.summary).toBe("fresh node");
  expect(runner.current()).toBe(live);
});

test("redacts credentials inside a published payload without changing its shape", async () => {
  const runner = createHostProofRunner(
    () =>
      Promise.resolve({
        outcome: "verified",
        code: null,
        summary: "node 24.1.0",
        payload: {
          version: "24.1.0",
          build: 42,
          ok: true,
          nested: { token: "sk-live-abcdefghijklmnopqrstuvwx", list: ["plain", "api_key=abcdefgh1234"] },
        },
      }),
    { schedule: manualSchedule().schedule },
  );
  const envelope = envelopeOf(await runner.run({ check: "node" }));
  expect(envelope.payload).toEqual({
    version: "24.1.0",
    build: 42,
    ok: true,
    nested: { token: "[redacted]", list: ["plain", "api_key=[redacted]"] },
  });
});

test("redacts credential shapes from every summary that leaves HostProof", async () => {
  const base64url43 = `Zx9_${"A".repeat(39)}`;
  const bearer = `Bearer ${"fake-credential-value-".repeat(2)}`;
  const pem = `-----BEGIN ${"PRIVATE KEY"}-----\nZmFrZQ==\n-----END ${"PRIVATE KEY"}-----`;
  expect(redactHostText("sk-abcdefghijklmnopqrst")).toBe("[redacted]");
  expect(redactHostText(`Authorization: ${bearer}`)).toBe("Authorization: [redacted]");
  expect(redactHostText(pem)).toBe("[redacted]");
  expect(redactHostText(`api ${base64url43}`)).toBe("api [redacted]");
  expect(redactHostText("token=supersecretvalue")).toBe("token=[redacted]");
  expect(redactHostText("node 24.1.0")).toBe("node 24.1.0");
});
