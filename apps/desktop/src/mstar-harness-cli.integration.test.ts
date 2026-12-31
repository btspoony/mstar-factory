/**
 * Real non-mock integration tests driving `createFactoryExec()` + `createMstarViewBridge()`
 * against the installed `mstar-harness 7.0.0` binary over two isolated temp `.mstar/` roots.
 */
import { mkdir, readdir, rmdir, unlink, writeFile } from "fs/promises";
import { expect, test } from "nsh/test";
import { createFactoryExec } from "./factory-exec";
import { createMstarViewBridge } from "./mstar-view-bridge";

async function removeTree(path: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(path);
  } catch {
    await unlink(path).catch(() => undefined);
    return;
  }
  for (const name of entries) {
    await removeTree(`${path}/${name}`);
  }
  await rmdir(path).catch(() => undefined);
}

let tempCounter = 0;

function makeTempRoot(dataDir: string, label: string): string {
  tempCounter += 1;
  const base = dataDir.replace(/\/+$/, "");
  return `${base}/mstar-fe-int-${label}-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}-${tempCounter}`;
}

async function seedProject(root: string, marker: string, relBundle: string): Promise<string> {
  const harness = `${root}/.mstar`;
  const bundleDir = `${harness}/notes/${relBundle}`;
  await mkdir(`${harness}/runs/r-active`, { recursive: true });
  await mkdir(`${harness}/runs/r-stopped`, { recursive: true });
  await mkdir(`${harness}/evidence`, { recursive: true });
  await mkdir(bundleDir, { recursive: true });

  await writeFile(
    `${harness}/runs/r-active/ledger.json`,
    JSON.stringify({
      version: 1,
      id: "r-active",
      createdAt: "2026-12-31T00:00:00.000Z",
      updatedAt: "2026-12-31T00:00:00.000Z",
      base: "deadbeef",
      target: "main",
      mode: "single",
      plan: "p1",
      status: "active",
      archived: null,
      tracks: [],
    }),
  );
  await writeFile(
    `${harness}/runs/r-stopped/ledger.json`,
    JSON.stringify({
      version: 1,
      id: "r-stopped",
      createdAt: "2026-12-31T00:00:00.000Z",
      updatedAt: "2026-12-31T00:00:00.000Z",
      base: "deadbeef",
      target: "main",
      mode: "single",
      plan: "p2",
      status: "stopped",
      archived: null,
      tracks: [],
    }),
  );
  await writeFile(
    `${bundleDir}/goal-contract.md`,
    [
      "---",
      "revision: r1",
      "process_lang: zh",
      "decisions:",
      "  - key: lock-dir",
      "    kind: lock",
      "    title: Lock direction",
      "    prompt: Lock this direction?",
      "    status: open",
      "  - key: pick-one",
      "    kind: choice",
      "    title: Pick one option",
      "    prompt: Which option?",
      "    status: open",
      "    options:",
      "      - id: opt-a",
      "        label: Option A",
      "      - id: opt-b",
      "        label: Option B",
      "---",
      `# ${marker}`,
      `Unique marker: ${marker}`,
      "",
    ].join("\n"),
  );
  return harness;
}

async function waitForFileEvent(
  factoryExec: ReturnType<typeof createFactoryExec>,
  watchId: string,
  expectedFileName: string,
  timeoutMs = 5_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const drained = await factoryExec.drainWatchEvents({ watchId });
    if (
      drained.ok &&
      drained.value.events.some(
        (ev) => ev.fileName === expectedFileName || ev.path.endsWith(`/${expectedFileName}`),
      )
    ) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

test("real mstar-harness 7.0.0: runs[] snapshot, .mstar/runs watch, fallback shape, lock/choice/supersedes decide, and dual view serve isolation", async () => {
  const factoryExec = createFactoryExec();

  // Always verify the live native decide guard before touching any filesystem path.
  const blocked = await factoryExec.mstarViewDecide({
    bundle: "notes:2026-12-31/demo-a",
    key: "lock-dir",
    revision: "r1",
    action: "lock-direction",
    humanConfirmed: false,
    source: "ai_foreman",
  });
  expect(blocked).toEqual({ ok: false, code: "INVALID_INPUT" });

  // Headless `nsh test` leaves `process.dataDir === null` and `nsh.json` restricts
  // `capabilities.fs.write` strictly to `${dataDir}`; mirror mindcore-bridge.test.ts and run
  // the full writable JS E2E when a dataDir is granted (the unconditional real temp-dir E2E
  // against mstar-harness 7.0.0 lives in `factory-exec/src/tests.rs`).
  if (process.dataDir === null) {
    console.log(
      "SKIP writable JS fixture section in mstar-harness-cli.integration.test.ts: process.dataDir is null (covered by factory-exec/src/tests.rs::real_mstar_harness_7_end_to_end_cli_watch_decide_and_dual_serve_isolation)",
    );
    return;
  }
  const rootA = makeTempRoot(process.dataDir, "proj-a");
  const rootB = makeTempRoot(process.dataDir, "proj-b");
  const relA = "2026-12-31/demo-a";
  const relB = "2026-12-31/demo-b";
  const bundleA = `notes:${relA}`;
  const bundleB = `notes:${relB}`;

  let bridgeA: ReturnType<typeof createMstarViewBridge> | null = null;
  let bridgeB: ReturnType<typeof createMstarViewBridge> | null = null;
  let watchId: string | null = null;

  try {
    const harnessA = await seedProject(rootA, "PROJECT_A_MARKER", relA);
    const harnessB = await seedProject(rootB, "PROJECT_B_MARKER", relB);

    // 1. Real status snapshot returns runs[] with active run (and stops/omits terminal run).
    bridgeA = createMstarViewBridge({ factoryExec, harnessPath: harnessA });
    const snapA = await bridgeA.refresh();
    expect(snapA.ok).toBe(true);
    if (!snapA.ok) return;
    const execRec = snapA.snapshot.execution as { readonly runs?: readonly { readonly id: string; readonly status: string }[] };
    expect(Array.isArray(execRec?.runs)).toBe(true);
    expect(execRec.runs?.some((r) => r.id === "r-active" && r.status === "active")).toBe(true);
    expect(execRec.runs?.some((r) => r.id === "r-stopped")).toBe(false);

    // 2. Real startMstarWatch includes `.mstar/runs/` and observes ledger writes.
    const startedWatch = await factoryExec.startMstarWatch({ harnessPath: harnessA });
    expect(startedWatch.ok).toBe(true);
    if (!startedWatch.ok) return;
    watchId = startedWatch.value.watchId;
    expect(startedWatch.value.watchedSubdirs).toContain("runs");

    await new Promise((resolve) => setTimeout(resolve, 150));
    await mkdir(`${harnessA}/runs/r-watch`, { recursive: true });
    await writeFile(
      `${harnessA}/runs/r-watch/ledger.json`,
      JSON.stringify({
        version: 1,
        id: "r-watch",
        createdAt: "2026-12-31T00:00:00.000Z",
        updatedAt: "2026-12-31T00:00:00.000Z",
        base: "deadbeef",
        target: "main",
        mode: "single",
        plan: "p-watch",
        status: "active",
        archived: null,
        tracks: [],
      }),
    );
    expect(await waitForFileEvent(factoryExec, watchId, "ledger.json")).toBe(true);

    // 3. Real fallback shape: view list + view decisions --pending.
    const listRes = await factoryExec.mstarViewList({ harnessPath: harnessA });
    const decRes = await factoryExec.mstarViewDecisions({ harnessPath: harnessA, pending: true });
    expect(listRes.ok).toBe(true);
    expect(decRes.ok).toBe(true);
    if (listRes.ok && decRes.ok) {
      const listEnv = listRes.value.data as { readonly data?: { readonly bundles?: readonly { readonly bundleId: string; readonly deeplinkPath: string }[] } };
      const decEnv = decRes.value.data as { readonly data?: { readonly decisions?: readonly unknown[]; readonly records?: readonly unknown[] } };
      expect(listEnv.data?.bundles?.some((b) => b.bundleId === bundleA && b.deeplinkPath === `/p/notes/${relA}`)).toBe(true);
      expect(Array.isArray(decEnv.data?.decisions)).toBe(true);
      expect((decEnv.data?.decisions?.length ?? 0) >= 2).toBe(true);
      expect(decEnv.data?.records).toEqual([]);
    }

    // 4. Real view decide: lock rejects `--option`, succeeds without `--option`; choice + supersedes succeed.
    const badLock = await bridgeA.decide({
      bundle: bundleA,
      key: "lock-dir",
      revision: "r1",
      action: "lock-direction",
      option: "lock-direction",
      humanConfirmed: true,
      source: "owner_click",
    });
    expect(badLock.ok).toBe(false);

    const goodLock = await bridgeA.decide({
      bundle: bundleA,
      key: "lock-dir",
      revision: "r1",
      action: "lock-direction",
      humanConfirmed: true,
      source: "owner_click",
    });
    expect(goodLock.ok).toBe(true);

    const firstChoice = await bridgeA.decide({
      bundle: bundleA,
      key: "pick-one",
      revision: "r1",
      action: "select",
      option: "opt-a",
      humanConfirmed: true,
      source: "owner_click",
    });
    expect(firstChoice.ok).toBe(true);
    const firstReceiptId = firstChoice.ok
      ? (firstChoice.data as { readonly data?: { readonly receipt?: { readonly decisionId?: string } } })?.data?.receipt?.decisionId
      : undefined;
    expect(typeof firstReceiptId).toBe("string");

    // Revising the choice receipt WITHOUT supersedes must fail.
    const missingSupersedes = await bridgeA.decide({
      bundle: bundleA,
      key: "pick-one",
      revision: "r1",
      action: "select",
      option: "opt-b",
      humanConfirmed: true,
      source: "owner_click",
    });
    expect(missingSupersedes.ok).toBe(false);

    // Revising WITH supersedes succeeds.
    const supersededChoice = await bridgeA.decide({
      bundle: bundleA,
      key: "pick-one",
      revision: "r1",
      action: "select",
      option: "opt-b",
      supersedes: firstReceiptId!,
      humanConfirmed: true,
      source: "owner_click",
    });
    expect(supersededChoice.ok).toBe(true);

    // 5. Real dual view serve isolation + HTTP 200 on `/p/notes/...` vs rejected `/p/f1/n1`.
    bridgeB = createMstarViewBridge({ factoryExec, harnessPath: harnessB });
    const openA = await bridgeA.openNode({ deeplinkPath: `/p/notes/${relA}` });
    const openB = await bridgeB.openNode({ deeplinkPath: `/p/notes/${relB}` });
    expect(openA.ok).toBe(true);
    expect(openB.ok).toBe(true);
    if (!openA.ok || !openB.ok) return;

    expect(openA.origin).not.toBe(openB.origin);
    expect(openA.serverKey).not.toBe(openB.serverKey);

    const tokenA = bridgeA.serverInfo({ harnessPath: harnessA })?.token ?? "";
    const resA200 = await fetch(openA.url);
    expect(resA200.status).toBe(200);
    const packetsResA = await fetch(`${openA.origin}/api/packets`);
    expect(packetsResA.status).toBe(200);
    const packetsA = await packetsResA.text();
    expect(packetsA).toContain("demo-a");
    expect(packetsA).not.toContain("demo-b");

    const resInvalid = await fetch(`${openA.origin}/p/f1/n1?token=${encodeURIComponent(tokenA)}`);
    expect(resInvalid.status === 403 || resInvalid.status === 404).toBe(true);

    const resB200 = await fetch(openB.url);
    expect(resB200.status).toBe(200);
    const packetsResB = await fetch(`${openB.origin}/api/packets`);
    expect(packetsResB.status).toBe(200);
    const packetsB = await packetsResB.text();
    expect(packetsB).toContain("demo-b");
    expect(packetsB).not.toContain("demo-a");
  } finally {
    if (watchId !== null) {
      await factoryExec.stopWatch({ watchId }).catch(() => undefined);
    }
    if (bridgeA !== null) {
      await bridgeA.dispose().catch(() => undefined);
    }
    if (bridgeB !== null) {
      await bridgeB.dispose().catch(() => undefined);
    }
    await factoryExec.mstarViewServeStop({}).catch(() => undefined);
    await removeTree(rootA).catch(() => undefined);
    await removeTree(rootB).catch(() => undefined);
  }
});
