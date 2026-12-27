import { expect, open, test } from "nsh/test";

// Opens the isolated Factory Soft preview. Every test drives fixtures only:
// there is no backend, timer or credential in this probe.
const PROBE = "./App.tsx";

async function ready() {
  const app = await open(PROBE, { platform: "macos", width: 720, height: 560 });
  await app.waitUntil(() => app.texts().includes("MStar Harness"));
  return app;
}

test("the compact 720 x 560 console keeps the roster, decision and send target reachable", async () => {
  const app = await ready();
  expect(app.windowIds()).toEqual(["console"]);

  const root = app.layout("id:factory-soft");
  expect(root).not.toBeNull();
  expect(root?.width).toBe(720);
  expect(root?.height).toBe(560);

  for (const selector of [
    "id:composer-send",
    "id:composer-input",
    "id:decision-confirm",
    "id:activity-toggle",
  ]) {
    const bounds = app.layout(selector);
    expect(bounds).not.toBeNull();
    expect(bounds!.x >= 0 && bounds!.y >= 0).toBeTruthy();
    expect(bounds!.x + bounds!.width <= 720).toBeTruthy();
    expect(bounds!.y + bounds!.height <= 560).toBeTruthy();
  }

  expect(app.shows("id:factory-row-harness")).toBeTruthy();
  expect(app.shows("id:factory-row-spoke")).toBeTruthy();
  expect(app.shows("id:factory-row-nexus")).toBeTruthy();
  expect(app.texts()).toContain("等你决定");
  expect(app.texts()).toContain("核对变更");
  expect(app.texts()).toContain("休眠中");
});

test("待我处理 narrows the roster to the factory that needs a decision", async () => {
  const app = await ready();
  expect(app.count("id:factory-row-harness")).toBe(1);
  expect(app.count("id:factory-row-spoke")).toBe(1);
  expect(app.count("id:factory-row-nexus")).toBe(1);

  await app.press("id:attention-filter");
  await app.waitUntil(() => app.count("id:factory-row-spoke") === 0);
  expect(app.count("id:factory-row-harness")).toBe(1);
  expect(app.count("id:factory-row-nexus")).toBe(0);

  await app.press("id:attention-filter");
  await app.waitUntil(() => app.count("id:factory-row-nexus") === 1);
  expect(app.count("id:factory-row-harness")).toBe(1);
  expect(app.count("id:factory-row-spoke")).toBe(1);
});

test("a decision needs an explicit choice and one confirmation; acknowledgement alone changes nothing", async () => {
  const app = await ready();
  expect(app.enabled("id:decision-confirm")).toBe(false);

  await app.press("id:decision-ack");
  await app.waitUntil(() => app.texts().includes("已知悉 · 仍待决定"));
  expect(app.shows("id:decision-question")).toBeTruthy();
  expect(app.shows("id:decision-ack-record")).toBeTruthy();
  expect(app.texts()).toContain("已记录知悉，等待你确认选择。");
  await app.press("id:factory-row-spoke");
  await app.press("id:factory-row-harness");
  await app.waitUntil(() => app.shows("id:decision-ack-record"));
  expect(app.enabled("id:decision-confirm")).toBe(false);

  await app.press("id:decision-option-core-only");
  expect(app.enabled("id:decision-confirm")).toBe(true);
  await app.press("id:decision-confirm");
  await app.waitUntil(() => app.texts().includes("已回复 · 等待 Foreman 确认"));
  expect(app.count("id:decision-option-core-only")).toBe(0);
  expect(app.texts().join("\n")).toContain("尚未收到处理结果");

  await app.press("id:probe-receipt-confirm");
  await app.waitUntil(() => app.texts().includes("Foreman 已确认"));
  expect(app.texts().join("\n")).toContain("已记录「先发布核心功能」");
});

test("keyboard selection follows the explicit-selection rule", async () => {
  const app = await ready();
  await app.press("id:decision-option-core-only");
  await app.keyboard.press("ArrowDown");
  expect(app.accessibility("id:decision-option-together")).toMatchObject({
    role: "radio",
    checked: "true",
  });
  await app.keyboard.press("1");
  expect(app.accessibility("id:decision-option-core-only")).toMatchObject({
    role: "radio",
    checked: "true",
  });
  expect(app.enabled("id:decision-confirm")).toBe(true);
});

test("message drafts stay separate per factory", async () => {
  const app = await ready();
  await app.paste("id:composer-input", { text: "release scope" });
  expect(app.value("id:composer-input")).toBe("release scope");

  await app.press("id:factory-row-spoke");
  await app.waitUntil(() => app.value("id:composer-input") === "");
  await app.paste("id:composer-input", { text: "change review" });

  await app.press("id:factory-row-harness");
  await app.waitUntil(() => app.value("id:composer-input") === "release scope");
  expect(app.texts().join("\n")).toContain("草稿");
});

test("IME composition never submits, and the next plain Return sends", async () => {
  const app = await ready();
  await app.press("id:factory-row-spoke");
  await app.paste("id:composer-input", { text: "ship" });
  await app.compose("id:composer-input", "pin");
  await app.keyboard.press("Enter");
  expect(app.count("id:composer-pending")).toBe(0);

  await app.compose("id:composer-input", "");
  await app.keyboard.press("Enter");
  await app.waitUntil(() => app.count("id:composer-pending") === 1);
});

test("typing keystroke by keystroke keeps every character and Return sends", async () => {
  const app = await ready();
  await app.press("id:factory-row-spoke");
  await app.paste("id:composer-input", { text: "" });
  for (const key of ["s", "h", "i", "p"]) await app.keyboard.press(key);
  await app.waitUntil(() => app.value("id:composer-input") === "ship");
  expect(app.value("id:composer-input")).toBe("ship");

  await app.keyboard.press("Enter");
  await app.waitUntil(() => app.count("id:composer-pending") === 1);
  await app.press("id:probe-receipt-confirm");
  await app.waitUntil(() => app.shows("id:sent-message-0"));
  expect(app.texts()).toContain("ship");
});

test("a refused send keeps the target draft and waits for a manual retry", async () => {
  const app = await ready();
  await app.press("id:scenario-refused");
  await app.waitUntil(() => app.shows("id:composer-refusal"));

  expect(app.value("id:composer-input")).toBe("先发布核心功能");
  expect(app.count("id:composer-pending")).toBe(0);
  expect(app.enabled("id:composer-send")).toBe(true);
  expect(app.texts().join("\n")).toContain("选择已保留，请手动重试。");
  expect(app.texts().join("\n")).toContain("草稿已保留，请手动重试。");
  expect(app.shows("id:decision-refusal")).toBeTruthy();
  expect(app.accessibility("id:decision-option-core-only")).toMatchObject({
    role: "radio",
    checked: "true",
  });
});

test("equal factory names are disambiguated by their stable id", async () => {
  const app = await ready();
  await app.press("id:scenario-duplicate");
  await app.waitUntil(() => app.texts().includes("Spoke · spoke-a"));
  expect(app.texts()).toContain("Spoke · spoke-b");
  expect(app.texts()).not.toContain("Spoke");
});

test("sleeping, stale and unavailable targets are read-only with a reason", async () => {
  const app = await ready();
  await app.press("id:factory-row-nexus");
  await app.waitUntil(() => app.shows("id:composer-readonly"));
  expect(app.texts()).toContain("工厂正在休眠，当前仅可查看记录。");
  expect(app.enabled("id:composer-input")).toBe(false);
  expect(app.enabled("id:composer-send")).toBe(false);

  await app.press("id:scenario-stale");
  await app.waitUntil(() => app.texts().includes("状态已过期，先等待 Foreman 刷新后再回复。"));
  expect(app.enabled("id:decision-confirm")).toBe(false);
  expect(app.enabled("id:decision-option-core-only")).toBe(false);
  expect(app.enabled("id:decision-option-together")).toBe(false);

  await app.press("id:scenario-unavailable");
  await app.waitUntil(() => app.texts().includes("连接不可用，暂时无法发送。"));
  expect(app.enabled("id:decision-confirm")).toBe(false);
  expect(app.enabled("id:decision-option-core-only")).toBe(false);
});

test("activity shows only the recorded events and collapses again", async () => {
  const app = await ready();
  expect(app.count("id:activity-events")).toBe(0);
  await app.press("id:activity-toggle");
  await app.waitUntil(() => app.count("id:activity-event-1") === 1);
  expect(app.texts()).toContain("核心功能验证通过");
  expect(app.texts().join("\n")).not.toMatch(/cost|progress|thinking|token/i);

  await app.press("id:activity-toggle");
  await app.waitFor("id:activity-events", { state: "gone" });
});

test("a factory with no events has no activity toggle and no activity events", async () => {
  const app = await ready();
  await app.press("id:scenario-duplicate");
  await app.waitUntil(() => app.shows("id:factory-row-spoke-b"));
  await app.press("id:factory-row-spoke-b");
  await app.waitUntil(() => app.shows("id:composer-readonly"));
  expect(app.count("id:activity-toggle")).toBe(0);
  expect(app.count("id:activity-events")).toBe(0);
});

test("a delivered message joins the thread and clears its pending state", async () => {
  const app = await ready();
  await app.press("id:factory-row-spoke");
  await app.paste("id:composer-input", { text: "review the diff" });
  await app.press("id:composer-send");
  await app.waitUntil(() => app.count("id:composer-pending") === 1);
  expect(app.enabled("id:composer-input")).toBe(false);
  expect(app.value("id:composer-input")).toBe("");
  await app.press("id:probe-receipt-confirm");
  await app.waitUntil(() => app.shows("id:sent-message-0"));
  expect(app.texts()).toContain("review the diff");
  expect(app.count("id:composer-pending")).toBe(0);
  expect(app.enabled("id:composer-input")).toBe(true);
});

test("the empty fixture has no factories and no composer", async () => {
  const app = await ready();
  await app.press("id:scenario-empty");
  await app.waitUntil(() => app.shows("id:workspace-empty"));
  expect(app.texts()).toContain("暂时没有待处理事项。");
  expect(app.count("id:composer-input")).toBe(0);
  expect(app.count("id:factory-row-harness")).toBe(0);
});
