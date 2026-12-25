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
  expect(app.shows("id:worker-row-t102")).toBe(true);

  for (const word of FORBIDDEN_COPY) expect(app.texts().join("\n")).not.toContain(word);
  await app.press("id:worker-panel-close");
  await app.waitUntil(() => !app.shows("id:worker-panel"), { timeout: 10000 });
});

test("kill and reclaim refresh the list and surface the empty state once workers are gone", async () => {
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
  await app.waitUntil(() => app.shows("id:worker-empty"), { timeout: 10000 });
  expect(app.texts()).toContain("当前没有活跃 Worker");
});
