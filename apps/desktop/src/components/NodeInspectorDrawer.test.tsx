import { expect, open, test } from "nsh/test";

const ENTRY = "./NodeInspectorDrawer.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 520, height: 820 } as const;
const FORBIDDEN_COPY = [
  "Agents Hub",
  "大脑",
  "Foreman 脑",
  "designme.dev",
  "hc --keep",
  "/skill:",
] as const;

function expectCleanCopy(texts: readonly string[]) {
  const joined = texts.join("\n");
  for (const word of FORBIDDEN_COPY) {
    expect(joined.toLowerCase()).not.toContain(word.toLowerCase());
  }
}

async function ready() {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 15000 });
  return app;
}

test("renders null when closed and closes on Escape key", async () => {
  const app = await ready();
  await app.press("id:harness-toggle-open");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });

  await app.press("id:harness-toggle-open");
  await app.waitUntil(() => app.shows("id:node-inspector-drawer"), { timeout: 10000 });

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:node-inspector-drawer"), { timeout: 10000 });
  expect(app.texts()).toContain("event:closed");
});

test("brief mode displays all 5 elements, zero-preselection inline L2 card, and 3 exits", async () => {
  const app = await ready();
  const texts = app.texts();

  // Header & mode tabs
  expect(texts).toContain("研发主管 · inbox 原子落盘");
  expect(texts).toContain("OMP (oh-my-pi) · feat/inbox-atomic · 已运行 12:34");
  expect(app.shows("id:inspector-tab-brief")).toBe(true);
  expect(app.shows("id:inspector-tab-mind")).toBe(true);

  // 1. Identity & status
  expect(app.shows("id:brief-identity")).toBe(true);
  expect(texts).toContain("● 运行中");
  expect(texts).toContain("12:34");

  // 2. Core conclusion
  expect(app.shows("id:brief-conclusion")).toBe(true);
  expect(texts).toContain("核心结论");

  // 3. Inline L2 decision card (zero preselection)
  expect(app.shows("id:brief-inline-l2")).toBe(true);
  expect(app.enabled("id:l2-confirm-card-ci")).toBe(false);
  expect(app.accessibility("id:l2-option-card-ci-merge")).toMatchObject({
    role: "radio",
    checked: "false",
  });
  await app.press("id:l2-option-card-ci-merge");
  await app.waitUntil(() => app.enabled("id:l2-confirm-card-ci"), { timeout: 10000 });
  await app.press("id:l2-confirm-card-ci");
  await app.waitUntil(() => app.shows("id:l2-record-card-ci"), { timeout: 10000 });
  expect(app.texts()).toContain("event:l2-confirm:card-ci");

  // 4. 3 clear exit buttons
  expect(app.shows("id:brief-exits")).toBe(true);
  expect(app.shows("id:brief-open-mstar-view")).toBe(true);
  expect(app.shows("id:brief-takeover-herdr")).toBe(true);
  expect(app.shows("id:brief-jump-mind")).toBe(true);

  await app.press("id:brief-open-mstar-view");
  await app.waitUntil(() => app.shows("id:inspector-action-notice"), { timeout: 10000 });
  expect(app.texts()).toContain("event:mstar-view:mstar-factory:t3a1");

  await app.press("id:brief-takeover-herdr");
  await app.waitUntil(() => app.texts().includes("event:herdr:hc://local/mstar-factory/t3a1"), {
    timeout: 10000,
  });

  // 5. Default-collapsed technical details
  expect(app.shows("id:brief-tech-toggle")).toBe(true);
  expect(app.shows("id:brief-tech-body")).toBe(false);
  expectCleanCopy(app.texts());
});

test("expanding technical details reveals hc address, files, snippet, and diff", async () => {
  const app = await ready();
  expect(app.shows("id:brief-tech-body")).toBe(false);

  await app.press("id:brief-tech-toggle");
  await app.waitUntil(() => app.shows("id:brief-tech-body"), { timeout: 10000 });

  const joined = app.texts().join("\n");
  expect(joined).toContain("hc://local/mstar-factory/t3a1");
  expect(joined).toContain("packages/hub/src/inbox-store.ts");
  expect(joined).toContain("write tmp -> rename inbox-004.json (atomic)");
  expect(joined).toContain("?? packages/hub/src/inbox-store.test.ts");

  // Switching to blocked node updates title and hides inline L2 when null
  await app.press("id:harness-switch-blocked");
  await app.waitUntil(() => app.texts().includes("当前阻塞"), { timeout: 10000 });
  expect(app.texts()).toContain("■ 阻塞");
  expect(app.shows("id:brief-inline-l2")).toBe(false);
  expect(app.shows("id:brief-tech-body")).toBe(false);
});

test("mind mode displays access summary, permission matrix, cognition notes, and candidate actions", async () => {
  const app = await ready();

  // Jump from brief exit button into mind mode
  expect(app.shows("id:inspector-scroll-brief")).toBe(true);
  expect(app.shows("id:inspector-scroll-mind")).toBe(false);
  await app.press("id:brief-jump-mind");
  await app.waitUntil(() => app.shows("id:mind-candidates"), { timeout: 10000 });
  expect(app.shows("id:inspector-scroll-mind")).toBe(true);
  expect(app.shows("id:inspector-scroll-brief")).toBe(false);

  const joined = app.texts().join("\n");
  expect(joined).toContain("Mindcore · factory:mstar-factory");
  expect(joined).toContain("Knowledge rev 4 · 2 条待归并");
  expect(joined).toContain("零 Unix Socket · 零 daemon");
  expect(joined).toContain("mindcore-nshm");
  expect(joined).toContain("mindcore-mcp (stdio) / mindcore-cli");
  expect(joined).toContain("macOS / Linux / Windows");
  expect(joined).toContain("recall");
  expect(joined).toContain("knowledge_read");
  expect(joined).toContain("capture");
  expect(joined).toContain("knowledge_write");
  expect(joined).toContain("仅 Hub 串行");
  expect(joined).toContain("判断 #1：hub_inbox 采用 tmp + rename 原子落盘保证幂等。");
  expect(app.shows("id:cand-row-cand-1")).toBe(true);
  expect(app.shows("id:cand-row-cand-2")).toBe(true);
  expect(app.shows("id:cand-row-cand-3")).toBe(true);
  // Already promoted row has no action buttons
  expect(app.shows("id:cand-promote-cand-3")).toBe(false);
  expect(app.shows("id:cand-drop-cand-3")).toBe(false);
  expectCleanCopy(app.texts());

  // Drop cand-2
  await app.press("id:cand-drop-cand-2");
  await app.waitUntil(() => app.texts().includes("event:review:mstar-factory:cand-2:drop"), {
    timeout: 10000,
  });
  expect(app.texts()).toContain("已 drop");

  // Promote cand-1
  await app.press("id:cand-promote-cand-1");
  await app.waitUntil(() => app.texts().includes("event:review:mstar-factory:cand-1:promote"), {
    timeout: 10000,
  });
  expect(app.enabled("id:mind-absorb-all")).toBe(false);
  expect(app.texts()).toContain("Knowledge rev 5 · 0 条待归并");
});

test("mind-only mode hides mode tabs and absorbAll invokes callback with factoryId", async () => {
  const app = await ready();
  await app.press("id:harness-mind-only");
  await app.waitUntil(() => app.shows("id:mind-candidates"), { timeout: 10000 });
  expect(app.shows("id:inspector-tab-brief")).toBe(false);
  expect(app.shows("id:inspector-tab-mind")).toBe(false);

  expect(app.enabled("id:mind-absorb-all")).toBe(true);
  await app.press("id:mind-absorb-all");
  await app.waitUntil(() => app.texts().includes("event:absorb:mstar-factory"), {
    timeout: 10000,
  });
  expect(app.enabled("id:mind-absorb-all")).toBe(false);
  expect(app.texts()).toContain("Knowledge rev 6 · 0 条待归并");
  expectCleanCopy(app.texts());
});
