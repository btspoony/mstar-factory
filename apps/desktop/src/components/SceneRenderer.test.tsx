import { expect, open, test } from "nsh/test";
import type { SceneRenderer } from "./SceneRenderer";
import { SCENE_RENDERERS, actorDisplayTitle, registerSceneRenderer, sceneRendererById } from "./SceneRenderer";
import type { SceneActorIR } from "./scene-ir-contract";

const ENTRY = "./SceneRenderer.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 980, height: 760 } as const;

const LAYER1_BANNED = [
  "画布总览",
  "工作安排模板",
  "清单兜底",
  "驱动与设置",
  "local",
  "local-mini",
  "gcp-vps",
  "Mindcore",
  "rev ",
  "capture",
  "promote",
  "drop",
  "absorb",
  "adopt",
  "running",
  "attention",
  "blocked",
  "done",
  "TAKING_OVER",
  "Foreman",
  "pm",
  "mgr",
  "drt",
  "0 Token",
  "0.6E",
  "OpenUI",
  "Live-Ref",
  "bundleId",
  "prRef",
  "worktree",
  "hc addr",
  "Herdr",
  "PetCue:",
  "在浏览器打开 MStar View",
  "在 Herdr 中接管",
  "引擎",
  "模型",
] as const;

const BOSS_COPY_REQUIRED = [
  "本机电脑",
  "工作室 Mini",
  "云端主机",
  "总管",
  "开发",
  "核验",
  "专项",
  "进行中",
  "等你拿主意",
  "卡住了",
  "已完成",
  "你正在亲自处理",
  "项目偏好与经验",
  "已记住 8 条偏好 · 2 条新经验等你点头",
  "此刻全局速览",
  "打开在线预览",
  "我来亲自接手",
  "交还给团队",
] as const;

const SHARED_IR_CONTENT = [
  "首页视觉方向打磨",
  "移动端配色核对",
  "夜间巡检报告复核",
  "接口文档专项整理",
  "图标资源归档",
  "首页主色调选暖色还是冷色？",
] as const;

test("scene renderer registry exposes both themes and supports extensible registration", () => {
  expect(SCENE_RENDERERS.length).toBe(2);
  expect(SCENE_RENDERERS.map((item) => item.id)).toEqual(["factory-soft-dashboard", "plain-list"]);
  expect(SCENE_RENDERERS.map((item) => item.label)).toEqual(["全局看板", "列表视图"]);
  expect(sceneRendererById("factory-soft-dashboard").id).toBe("factory-soft-dashboard");
  expect(sceneRendererById("plain-list").id).toBe("plain-list");
  expect(typeof sceneRendererById("factory-soft-dashboard").render).toBe("function");

  const extraTheme: SceneRenderer = {
    id: "phase2-pixel-house",
    label: "像素小屋",
    render: () => null,
  };
  const unregister = registerSceneRenderer(extraTheme);
  try {
    expect(SCENE_RENDERERS).toContain(extraTheme);
    expect(SCENE_RENDERERS.length).toBe(3);
    expect(sceneRendererById("phase2-pixel-house")).toBe(extraTheme);
  } finally {
    unregister();
  }
  expect(SCENE_RENDERERS.length).toBe(2);
  expect(SCENE_RENDERERS.map((item) => item.id)).toEqual(["factory-soft-dashboard", "plain-list"]);
});

test("both SceneRenderer themes render Layer 1 boss copy from the same FactorySceneIR with zero jargon or fake metrics", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
  expect(app.shows("id:scene-status-legend")).toBe(true);

  for (const rendererId of ["factory-soft-dashboard", "plain-list"] as const) {
    if (rendererId === "plain-list") {
      await app.press("id:btn-theme-list");
      await app.waitUntil(() => app.shows("id:scene-plain-table"), { timeout: 10000 });
      expect(app.shows("id:scene-dashboard")).toBe(false);
      expect(app.shows("id:scene-plain-expert-col")).toBe(false);
      const headers = app.texts().join("\n");
      for (const column of ["事项", "所在位置", "分工", "状态", "真实已耗时", "操作"]) {
        expect(headers).toContain(column);
      }
      expect(headers).toContain("02:05");
    } else {
      expect(app.shows("id:scene-plain-table")).toBe(false);
      expect(app.texts().join("\n")).toContain("已耗时 02:05");
    }

    const body = app.texts().join("\n");
    for (const required of BOSS_COPY_REQUIRED) {
      expect(body).toContain(required);
    }
    for (const shared of SHARED_IR_CONTENT) {
      expect(body).toContain(shared);
    }
    for (const banned of LAYER1_BANNED) {
      expect(body).not.toContain(banned);
    }
    expect(body).not.toContain("%");
    expect(body).not.toContain("ETA");
  }
});

test("detailMode toggles Layer 1 and Layer 2 expert fields in both themes", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });

  for (const theme of ["dashboard", "list"] as const) {
    if (theme === "list") {
      await app.press("id:btn-theme-list");
      await app.waitUntil(() => app.shows("id:scene-plain-table"), { timeout: 10000 });
    } else {
      await app.press("id:btn-theme-dashboard");
      await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 10000 });
    }

    await app.press("id:btn-detail-mode");
    await app.waitUntil(() => app.texts().join("\n").includes("Mindcore 0.2.0"), { timeout: 10000 });
    const expertBody = app.texts().join("\n");
    for (const expected of [
      "local",
      "local-mini",
      "100.108.6.56",
      "gcp-vps",
      "mstar.tailnet.ts.net",
      "local/hc-orche-1",
      "feat/home-visual",
      "default-high",
      "claude-sonnet-4",
      "rev 12",
      "capture",
      "OpenUI",
      "0 Token",
      "0.6E",
      "PetCue",
      "bundleId",
      "prRef",
      "bundle-778",
      "PR-42",
      "rev 3",
      "bundle-dec-9",
      "PR-99",
    ]) {
      expect(expertBody).toContain(expected);
    }
    if (theme === "list") {
      expect(expertBody).toContain("底层地址");
      expect(expertBody).toContain("分支");
      expect(app.shows("id:scene-plain-expert-col")).toBe(true);
      expect(expertBody).toContain("pm");
    } else {
      expect(expertBody).toContain("hc 地址");
    }

    await app.press("id:btn-detail-mode");
    await app.waitUntil(() => !app.texts().join("\n").includes("Mindcore 0.2.0"), { timeout: 10000 });
    const collapsedBody = app.texts().join("\n");
    for (const expertOnly of ["Mindcore 0.2.0", "OpenUI", "bundleId", "prRef", "PetCue:", "0 Token", "feat/home-visual"]) {
      expect(collapsedBody).not.toContain(expertOnly);
    }
    for (const banned of LAYER1_BANNED) {
      expect(collapsedBody).not.toContain(banned);
    }
  }
});

test("actorDisplayTitle falls back to boss role labels in Layer 1 without raw hc addresses", () => {
  const base: SceneActorIR = {
    id: "a-1",
    address: "hc-addr-1",
    machineId: "local",
    kind: "managed_subagent",
    role: "pm",
    title: "hc-addr-1",
    statusSummary: "",
    state: "working",
    takingOver: false,
    createdMs: null,
    updatedMs: null,
    hasMStarView: false,
  };
  expect(actorDisplayTitle({ ...base, title: "看板主线" }, false)).toBe("看板主线");
  expect(actorDisplayTitle(base, false)).toBe("开发");
  expect(actorDisplayTitle({ ...base, title: "  " }, false)).toBe("开发");
  expect(actorDisplayTitle({ ...base, role: "drt" }, false)).toBe("专项");
  expect(actorDisplayTitle({ ...base, role: "external", kind: "external_hc" }, false)).toBe("外部协作");
  expect(actorDisplayTitle(base, true)).toBe("hc-addr-1");
});

test("SceneRenderer actions fire callbacks in both themes", async () => {
  for (const theme of ["dashboard", "list"] as const) {
    const app = await open(ENTRY, DESKTOP);
    await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
    if (theme === "list") {
      await app.press("id:btn-theme-list");
      await app.waitUntil(() => app.shows("id:scene-plain-table"), { timeout: 10000 });
    }

    const steps: readonly [string, string][] = [
      ["scene-actor-select-a-orche", "select-actor:a-orche"],
      ["scene-actor-takeover-a-worker", "takeover:a-worker"],
      ["scene-actor-handback-a-taking", "handback:a-taking"],
      ["scene-actor-preview-a-orche", "preview:http://127.0.0.1:4173/orche"],
      ["scene-decision-select-d-1", "select-decision:d-1"],
      ["scene-decision-jump-d-1", "jump-decision:d-1"],
      ["scene-decision-preview-d-1", "preview:http://127.0.0.1:4173/decision"],
      ["scene-memory-select-f-1", "select-memory:f-1"],
    ];
    for (const [buttonId, expectedEntry] of steps) {
      await app.press(`id:${buttonId}`);
      await app.waitUntil(() => app.texts().join("\n").includes(expectedEntry), { timeout: 10000 });
      expect(app.texts().join("\n")).toContain(expectedEntry);
    }
  }
});

test("an extra SceneRenderer can render the same IR without changing existing themes", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:scene-dashboard"), { timeout: 15000 });
  await app.press("id:btn-custom-theme");
  await app.waitUntil(() => app.shows("id:scene-custom-theme"), { timeout: 10000 });
  expect(app.texts().join("\n")).toContain("自定义小屋看到 5 个事项与 1 件拍板");
  await app.press("id:custom-theme-pick");
  await app.waitUntil(() => app.texts().join("\n").includes("select-actor:a-orche"), { timeout: 10000 });
});
