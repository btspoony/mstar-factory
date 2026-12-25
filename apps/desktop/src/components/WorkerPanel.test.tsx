import { expect, open, test } from "nsh/test";

const ENTRY = "./WorkerPanel.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 720, height: 560 } as const;
const FORBIDDEN_COPY = ["Agents Hub", "大脑", "Foreman 脑"] as const;

test("lists workers and shows read output and worktree status/diff without hiding refused rows", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:worker-row-t101"), { timeout: 15000 });
  expect(app.shows("id:worker-row-t102")).toBe(true);
  expect(app.layout("id:worker-panel")).toMatchObject({ width: 720, height: 560 });
  expect(app.texts()).toContain("t101");
  expect(app.texts()).toContain("alpha-worker");
  expect(app.texts()).toContain("working");
  expect(app.texts().join("\n")).toContain("dispatch_id=order-1/cell-a/1");

  await app.press("id:worker-read-t101");
  await app.waitUntil(() => app.shows("id:worker-output-t101"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("output for t101");

  await app.press("id:worker-status-t101");
  await app.waitUntil(() => app.shows("id:worker-diff-t101"), { timeout: 10000 });
  const diffText = app.texts().join("\n");
  expect(diffText).toContain("branch.status for wt_aaaaaaaaaaaaaaaa");
  expect(diffText).toContain("diff stat for wt_aaaaaaaaaaaaaaaa");

  await app.press("id:worker-kill-t101");
  await app.waitUntil(() => app.shows("id:worker-error-t101"), { timeout: 10000 });
  expect(app.texts()).toContain("t101|factory-1|cell-a|order-1/cell-a/1");
  expect(app.shows("id:worker-row-t101")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("LABEL_MISMATCH");

  await app.press("id:worker-reclaim-t102");
  await app.waitUntil(() => app.shows("id:worker-error-t102"), { timeout: 10000 });
  expect(app.shows("id:worker-row-t102")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("WORKTREE_NOT_OWNED");

  await app.press("id:worker-refresh");
  await app.wait(100);
  expect(app.shows("id:worker-row-t101")).toBe(true);
  // The refused reclaim still killed t102 first, so the refresh lists only the live worker.
  expect(app.shows("id:worker-row-t102")).toBe(false);

  for (const word of FORBIDDEN_COPY) expect(app.texts().join("\n")).not.toContain(word);
  await app.press("id:worker-panel-close");
  await app.waitUntil(() => !app.shows("id:worker-panel"), { timeout: 10000 });
});

test("kill and reclaim refresh the list and leave only finished workers once live workers are gone", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:worker-row-t101"), { timeout: 15000 });
  expect(app.shows("id:worker-empty")).toBe(false);

  await app.press("id:worker-kill-t101");
  await app.waitUntil(() => app.shows("id:worker-error-t101"), { timeout: 10000 });
  expect(app.shows("id:worker-row-t101")).toBe(true);
  await app.press("id:worker-kill-t101");
  await app.waitUntil(() => !app.shows("id:worker-row-t101"), { timeout: 10000 });
  expect(app.shows("id:worker-row-t102")).toBe(true);

  await app.press("id:worker-reclaim-t102");
  await app.waitUntil(() => app.shows("id:worker-error-t102"), { timeout: 10000 });
  expect(app.shows("id:worker-row-t102")).toBe(true);
  await app.press("id:worker-reclaim-t102");
  await app.waitUntil(() => !app.shows("id:worker-row-t102"), { timeout: 10000 });
  // The already-finished worker stays listed for status/reclaim once no live workers remain.
  expect(app.shows("id:worker-row-t103")).toBe(true);
  expect(app.shows("id:worker-empty")).toBe(false);
});

test("lists finished workers via includeFinished and keeps status and reclaim reachable", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:worker-row-t103"), { timeout: 15000 });
  const listCalls = app.texts().find((text) => text.includes("includeFinished:")) ?? "";
  expect(listCalls).toContain("includeFinished:true");
  expect(app.shows("id:worker-row-t101")).toBe(true);
  expect(app.texts()).toContain("finished");
  expect(app.shows("id:worker-empty")).toBe(false);

  await app.press("id:worker-read-t103");
  await app.waitUntil(() => app.shows("id:worker-output-t103"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("output for t103");

  await app.press("id:worker-status-t103");
  await app.waitUntil(() => app.shows("id:worker-diff-t103"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("branch.status for wt_cccccccccccccccc");
  expect(app.texts().join("\n")).toContain("diff stat for wt_cccccccccccccccc");

  await app.press("id:worker-kill-t103");
  await app.waitUntil(() => app.shows("id:worker-error-t103"), { timeout: 10000 });
  expect(app.texts()).toContain("该 Worker 已不存在，请刷新列表");
  expect(app.shows("id:worker-row-t103")).toBe(true);

  await app.press("id:worker-reclaim-t103");
  await app.waitUntil(
    () => (app.texts().find((text) => text.includes("kill:t103")) ?? "").includes("remove:cell-c"),
    { timeout: 10000 },
  );
  const calls = app.texts().find((text) => text.includes("kill:t103")) ?? "";
  expect(calls).toContain("kill:t103");
  expect(calls.indexOf("remove:cell-c")).toBeGreaterThan(calls.indexOf("kill:t103"));
  expect(app.shows("id:worker-row-t103")).toBe(true);
});

test("reclaim kills a live worker before removing the worktree and leaves no orphan when remove is refused", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:worker-row-t102"), { timeout: 15000 });
  await app.press("id:worker-reclaim-t102");
  await app.waitUntil(() => app.shows("id:worker-error-t102"), { timeout: 10000 });
  const calls = app.texts().find((text) => text.startsWith("verify:")) ?? "";
  expect(calls).toContain("verify:wt_bbbbbbbbbbbbbbbb:order-2/cell-b/1");
  expect(calls.indexOf("kill:t102")).toBeGreaterThan(-1);
  expect(calls.indexOf("remove:cell-b")).toBeGreaterThan(calls.indexOf("kill:t102"));

  // The kill already ended the live terminal even though the worktree removal was refused.
  await app.press("id:worker-refresh");
  await app.waitUntil(() => !app.shows("id:worker-row-t102"), { timeout: 10000 });
  expect(app.shows("id:worker-row-t101")).toBe(true);
});

test("a refused kill keeps the row and never removes its worktree", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:worker-row-t101"), { timeout: 15000 });
  await app.press("id:worker-reclaim-t101");
  await app.waitUntil(() => app.shows("id:worker-error-t101"), { timeout: 10000 });
  expect(app.shows("id:worker-row-t101")).toBe(true);
  const calls = app.texts().find((text) => text.startsWith("verify:")) ?? "";
  expect(calls).toContain("kill:t101");
  expect(calls).not.toContain("remove:cell-a");
  await app.press("id:worker-refresh");
  await app.wait(100);
  expect(app.shows("id:worker-row-t101")).toBe(true);
});

test("a changed HEAD raises BASE_HEAD_CHANGED on status and reclaim while keeping the row", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:worker-row-t101"), { timeout: 15000 });
  await app.press("id:worker-move-head");
  await app.press("id:worker-status-t101");
  await app.waitUntil(() => app.shows("id:worker-error-t101"), { timeout: 10000 });
  expect(app.texts()).toContain("分支基点已变化，请先确认差异");
  expect(app.texts()).toContain("BASE_HEAD_CHANGED");
  expect(app.shows("id:worker-row-t101")).toBe(true);

  await app.press("id:worker-reclaim-t101");
  await app.wait(100);
  const calls = app.texts().find((text) => text.startsWith("verify:")) ?? "";
  expect(calls).not.toContain("kill:t101");
  expect(calls).not.toContain("remove:cell-a");
  expect(app.shows("id:worker-row-t101")).toBe(true);
});
