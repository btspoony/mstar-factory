/**
 * End-to-end integration coverage for the live Foreman console:
 * A) the real NSHM agents-hub boundary over the mock ACP agent, and
 * B) the real SingleProcessHub over an in-memory store and a fake brain port.
 */
import { expect, test } from "nsh/test";
import { AgentsHub } from "agents-hub";
import type { FrameView, ModelCatalogView, ReclaimProofView } from "agents-hub";
import { resolve } from "path";
import type { LeaseDb } from "../../../packages/node/src/workspace/lease.ts";
import { FACTORY_REGISTRY_SCHEMA, migrateFactoryRegistry } from "../../../packages/node/src/workspace/factory-registry.ts";
import { FOREMAN_ARCHIVE_SCHEMA, migrateForemanArchive } from "../../../packages/node/src/workspace/foreman-archive.ts";
import type {
  ExternalBrainFrame,
  ExternalBrainOpenRequest,
  ExternalBrainPort,
  ExternalBrainRefusalCode,
  ExternalBrainResult,
  ExternalBrainSession,
} from "../../../packages/hub/src/external-brain-port.ts";
import type { ForemanAlarm } from "../../../packages/hub/src/foreman-alarms.ts";
import type { ConversationSnapshot } from "../../../packages/hub/src/foreman-conversation.ts";
import { petActivityFor } from "./console-state";
import { createSingleProcessHub, type SingleProcessHub } from "./single-process-hub";
import { openStore } from "./store-nsh";

const TARGET_TIMEOUT_MS = 60_000;
const TARGET = { id: "mock-acp", executable: "mock-acp" } as const;

function expectReclaimed(proof: ReclaimProofView): void {
  expect(["gone", "zombies_only"]).toContain(proof.treeExit);
  expect(proof.survivors).toBe(0);
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let step = 0; step < 500 && !predicate(); step += 1) await Promise.resolve();
  expect(predicate()).toBe(true);
}

async function conversationWith(
  hub: SingleProcessHub,
  id: Parameters<SingleProcessHub["readConversation"]>[0],
  count: number,
): Promise<ConversationSnapshot | null> {
  let snapshot: ConversationSnapshot | null = null;
  for (let step = 0; step < 500; step += 1) {
    snapshot = await hub.readConversation(id);
    if (snapshot !== null && snapshot.entries.length >= count) return snapshot;
    await Promise.resolve();
  }
  return snapshot;
}

async function mounted(hub: SingleProcessHub): Promise<void> {
  for (let step = 0; step < 200 && hub.episodes === null; step += 1) await Promise.resolve();
  expect(hub.episodes).not.toBeNull();
}

function memoryDb(): { readonly db: LeaseDb } {
  const raw = openStore(":memory:");
  const connection = {
    exec: (sql: string) => raw.exec(sql),
    prepare: (sql: string) => raw.prepare(sql),
    get isTransaction() {
      return raw.isTransaction;
    },
    close: () => raw.close(),
  };
  const db: LeaseDb = { path: ":memory:", connection, close: () => connection.close() };
  connection.exec(FACTORY_REGISTRY_SCHEMA);
  migrateFactoryRegistry(db);
  connection.exec(FOREMAN_ARCHIVE_SCHEMA);
  migrateForemanArchive(db);
  return { db };
}

type FakeTurn =
  | { readonly kind: "stream"; readonly frames: readonly ExternalBrainFrame[] }
  | { readonly kind: "fail"; readonly code: ExternalBrainRefusalCode; readonly message: string }
  | { readonly kind: "pending" };

function fakeBrain(scripts: readonly FakeTurn[]): {
  readonly port: ExternalBrainPort;
  readonly openCalls: () => readonly ExternalBrainOpenRequest[];
  readonly turnStarted: () => number;
} {
  let turns = 0;
  let started = 0;
  const openCalls: ExternalBrainOpenRequest[] = [];
  const port: ExternalBrainPort = {
    discover: async () => ({ ok: true, value: [TARGET] }),
    probe: async () => ({ ok: true, value: undefined }),
    async openSession(request: ExternalBrainOpenRequest): Promise<ExternalBrainResult<ExternalBrainSession>> {
      openCalls.push(request);
      const session: ExternalBrainSession = {
        pgid: null,
        async turn(_prompt, onFrame, signal): Promise<ExternalBrainResult<void>> {
          const script = scripts[turns];
          turns += 1;
          started += 1;
          if (script === undefined) {
            return { ok: false, code: "PROVIDER_FAILED", message: "no scripted turn" };
          }
          if (script.kind === "stream") {
            for (const frame of script.frames) onFrame(frame);
            return { ok: true, value: undefined };
          }
          if (script.kind === "fail") {
            return { ok: false, code: script.code, message: script.message };
          }
          await new Promise<void>((resolveAbort) => {
            if (signal?.aborted === true) resolveAbort();
            else signal?.addEventListener("abort", () => resolveAbort(), { once: true });
          });
          return { ok: false, code: "CANCELLED", message: "turn aborted" };
        },
        cancel() {},
        async close() {
          return { pgid: null, treeState: "gone" };
        },
      };
      return { ok: true, value: session };
    },
  };
  return { port, openCalls: () => openCalls, turnStarted: () => started };
}

test(
  "the real agents-hub boundary lists models defensively and streams, cancels and reclaims a workspace session",
  async () => {
    const cwd = resolve(".");
    const program = resolve("tests/mock-acp.mjs");
    const hub = await AgentsHub.open({ cwd });
    try {
      const runtime = await hub.registerAcpAgent({ id: "mock-acp", program, argv: [] });
      expect(runtime.entry).toBe("mock-acp");
      const probe = await hub.probeFor(runtime, "agentic");
      expect(probe.profile).toBe("agentic");
      expect(probe.driver).toBe("acp");

      let catalog: ModelCatalogView | null = null;
      let refusalCode: string | null = null;
      try {
        catalog = await hub.listModels(runtime);
      } catch (error) {
        refusalCode = AgentsHub.parseRefusal(error)?.code ?? null;
      }
      if (catalog !== null) {
        expect(Array.isArray(catalog.providers)).toBe(true);
      } else {
        expect(refusalCode).not.toBeNull();
      }

      const session = await hub.openSession(runtime, { profile: "agentic", cwd, timeoutMs: 10_000 });
      try {
        const frames: FrameView[] = [];
        const outcome = await session.turn({ prompt: "hello mock" }, (frame) => {
          frames.push(frame);
        });
        expect(outcome.stop.reason).toBe("end_turn");
        const texts = frames
          .filter((frame): frame is Extract<FrameView, { kind: "text" }> => frame.kind === "text")
          .map((frame) => frame.delta)
          .join("");
        const thoughts = frames
          .filter((frame): frame is Extract<FrameView, { kind: "thought" }> => frame.kind === "thought")
          .map((frame) => frame.delta)
          .join("");
        expect(texts).toContain("Hello from mock-acp.");
        expect(thoughts).toContain("Thinking about the mock.");
      } finally {
        const proof = await session.close();
        expectReclaimed(proof);
      }

      const hangRuntime = await hub.registerAcpAgent({
        id: "mock-acp-hang",
        program,
        argv: ["--mode=hang"],
      });
      expect(hangRuntime.entry).toBe("mock-acp-hang");
      const hangSession = await hub.openSession(hangRuntime, { profile: "agentic", cwd, timeoutMs: 10_000 });
      try {
        const pending = hangSession.turn({ prompt: "wait for cancel" }, () => {});
        await Promise.resolve();
        await hangSession.cancel();
        const outcome = await pending;
        expect(outcome.stop.reason).toBe("cancelled");
      } finally {
        const proof = await hangSession.close();
        expectReclaimed(proof);
      }
    } finally {
      await hub.close();
    }
  },
  TARGET_TIMEOUT_MS,
);

test(
  "the live hub integrates factories, frames, alarms, cancel and the PetDock aggregate over a fake brain port",
  async () => {
    const { db } = memoryDb();
    const frames: readonly ExternalBrainFrame[] = [
      { kind: "text", text: "hello from the fake brain" },
      { kind: "thought", text: "thinking about the greeting" },
      { kind: "tool_call", callId: "call-1", name: "read" },
      { kind: "tool_call_update", callId: "call-1", status: "completed" },
      { kind: "status", status: "failed" },
    ];
    const brain = fakeBrain([
      { kind: "stream", frames },
      { kind: "fail", code: "HOST_AUTH_UNAVAILABLE", message: "host credential unavailable" },
      { kind: "pending" },
    ]);
    const created: string[] = [];
    const hub = createSingleProcessHub({
      target: TARGET,
      brain: brain.port,
      openDb: async () => db,
      pathsFor: (id) => ({
        root: `/data/factories/${id}`,
        workspace: `/data/factories/${id}/workspace`,
        mind: `/data/factories/${id}/mind`,
      }),
      mkdir: async (path) => {
        created.push(path);
      },
      sessionRequest: (id) => ({
        cwd: `/data/factories/${id}/workspace`,
        model: { provider: "openai-api", modelId: "gpt-5.1-codex" },
      }),
    });
    try {
      await mounted(hub);

      const factory = await hub.createFactory("Demo");
      expect(factory).not.toBeNull();
      const id = factory!.id;
      expect(created).toEqual([
        `/data/factories/${id}`,
        `/data/factories/${id}/workspace`,
        `/data/factories/${id}/mind`,
      ]);
      expect(hub.listFactories()).toEqual([factory]);

      const seen: { readonly factoryId: string; readonly frame: ExternalBrainFrame }[] = [];
      const alarmEvents: ForemanAlarm[] = [];
      hub.bus.on("foreman.frame", (event) => seen.push({ factoryId: event.factoryId, frame: event.frame }));
      hub.bus.on("foreman.alarm", (event) => alarmEvents.push(event.alarm));

      expect((await hub.sendMessage(id, "hello")).status).toBe("admitted");
      await waitFor(() => seen.length === frames.length);
      expect(seen).toEqual(frames.map((frame) => ({ factoryId: id, frame })));
      expect(seen.map((event) => event.frame.kind)).toEqual([
        "text",
        "thought",
        "tool_call",
        "tool_call_update",
        "status",
      ]);
      expect(seen[4]?.frame).toEqual({ kind: "status", status: "failed" });
      expect(brain.openCalls()).toEqual([
        {
          target: TARGET,
          cwd: `/data/factories/${id}/workspace`,
          model: { provider: "openai-api", modelId: "gpt-5.1-codex" },
        },
      ]);
      expect(alarmEvents).toEqual([]);
      expect(hub.listAlarms()).toEqual([]);
      const first = await conversationWith(hub, id, 2);
      expect(first?.entries.map((entry) => ({ role: entry.role, text: entry.text }))).toEqual([
        { role: "human", text: "hello" },
        { role: "foreman", text: "hello from the fake brain" },
      ]);
      expect(first?.turn.inFlight).toBe(false);

      const originalError = console.error;
      const logged: string[] = [];
      console.error = (...args: unknown[]) => {
        logged.push(args.map((arg) => String(arg)).join(" "));
      };
      try {
        expect((await hub.sendMessage(id, "second")).status).toBe("admitted");
        await waitFor(() => hub.listAlarms().length === 1);
        await waitFor(() => hub.activeWork() === 0);
      } finally {
        console.error = originalError;
      }
      expect(logged.some((line) => line.includes("foreman alarm"))).toBe(true);
      const alarms = hub.listAlarms();
      expect(alarms).toHaveLength(1);
      const alarm = alarms[0]!;
      expect(alarm.factoryId).toBe(id);
      expect(alarm.acknowledgedAt).toBeNull();
      expect(alarm.reason).toContain("resident turn failed");
      expect(alarm.reason).toContain("HOST_AUTH_UNAVAILABLE");
      expect(alarmEvents).toEqual([alarm]);

      const openAlarms = (): number => hub.listAlarms().filter((item) => item.acknowledgedAt === null).length;
      const attention = petActivityFor(openAlarms(), false);
      expect(attention.mode).toBe("needs-attention");
      expect(attention.count).toBeGreaterThan(0);
      expect(hub.acknowledgeAlarm(alarm.alarmId)).toBe(true);
      expect(openAlarms()).toBe(0);
      expect(petActivityFor(0, false)).toEqual({ mode: "idle", label: "待命", count: 0 });

      expect((await hub.sendMessage(id, "pending")).status).toBe("admitted");
      await waitFor(() => brain.turnStarted() === 3);
      await hub.cancelTurn(id);
      const final = await conversationWith(hub, id, 5);
      expect(final?.entries.map((entry) => entry.role)).toEqual([
        "human",
        "foreman",
        "human",
        "human",
        "turn-failed",
      ]);
      expect(final?.entries[3]?.text).toBe("pending");
      expect(final?.entries[4]?.role).toBe("turn-failed");
      expect(final?.turn.inFlight).toBe(false);
      expect(brain.openCalls()).toHaveLength(2);
    } finally {
      await hub.dispose();
    }
  },
  TARGET_TIMEOUT_MS,
);
