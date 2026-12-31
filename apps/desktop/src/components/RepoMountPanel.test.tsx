import { expect, open, test, type App } from "nsh/test";
import {
  ZERO_REPO_LAUNCH_COPY,
  executeLaunchOrche,
  explicitLaunchFailure,
  groupMountedReposByProject,
  resolveLaunchRepoHandle,
} from "./RepoMountPanel";
import type { SingleProcessHub } from "../single-process-hub";

const ENTRY = "./RepoMountPanel.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 720, height: 560 } as const;
const FORBIDDEN_COPY = ["Agents Hub", "大脑", "Foreman 脑"] as const;

async function fillAndAttach(app: App, path: string) {
  if (app.value("id:repo-path-input")) await app.clear("id:repo-path-input");
  await app.paste("id:repo-path-input", { text: path });
  await app.press("id:repo-attach");
}

test("attaches repos, surfaces gitignore warnings, verifies, detaches and closes inside 720 x 560", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:repo-path-input"), { timeout: 15000 });
  expect(app.shows("id:repo-attach")).toBe(true);
  expect(app.shows("id:repo-empty")).toBe(true);
  expect(app.layout("id:repo-mount-panel")).toMatchObject({ width: 720, height: 560 });

  await fillAndAttach(app, "/tmp/not-a-repo");
  await app.waitUntil(() => app.shows("id:repo-mount-error"), { timeout: 10000 });
  expect(app.texts()).toContain("无法挂载：不是 Git 仓库根目录");

  await fillAndAttach(app, "/tmp/missing-ignore");
  await app.waitUntil(() => app.texts().includes("无法继续：请先在 .gitignore 中忽略 .mstar/"), { timeout: 10000 });

  await fillAndAttach(app, "/tmp/alpha");
  await app.waitUntil(() => app.shows("id:repo-row-repo_alpha"), { timeout: 10000 });
  for (const text of ["alpha", "main", "111122223333"]) expect(app.texts()).toContain(text);
  expect(app.shows("id:repo-gitignore-ok")).toBe(true);
  expect(app.shows("id:repo-gitignore-missing")).toBe(false);

  await fillAndAttach(app, "/tmp/beta");
  await app.waitUntil(() => app.shows("id:repo-row-repo_beta"), { timeout: 10000 });
  expect(app.shows("id:repo-gitignore-missing")).toBe(true);
  expect(app.texts()).toContain("未忽略 .mstar/");
  expect(app.shows("id:repo-verify-repo_beta")).toBe(true);
  expect(app.shows("id:repo-detach-repo_beta")).toBe(true);

  await app.press("id:repo-verify-repo_beta");
  await app.waitUntil(() => app.texts().includes("999900001111"), { timeout: 10000 });
  expect(app.shows("id:repo-gitignore-missing")).toBe(false);

  await app.press("id:repo-detach-repo_alpha");
  await app.waitUntil(() => !app.shows("id:repo-row-repo_alpha"), { timeout: 10000 });
  expect(app.shows("id:repo-row-repo_beta")).toBe(true);

  await fillAndAttach(app, "/tmp/locked");
  await app.waitUntil(() => app.shows("id:repo-row-repo_locked"), { timeout: 10000 });
  await app.press("id:repo-detach-repo_locked");
  await app.waitUntil(() => app.shows("id:repo-error-repo_locked"), { timeout: 10000 });
  expect(app.shows("id:repo-row-repo_locked")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("REPO_NOT_ATTACHED");

  for (const word of FORBIDDEN_COPY) expect(app.texts().join("\n")).not.toContain(word);
  await app.press("id:repo-panel-close");
  await app.waitUntil(() => !app.shows("id:repo-mount-panel"), { timeout: 10000 });
  expect(app.shows("id:repo-path-input")).toBe(false);
});

test("defaults binding to the selected factory, supports choosing another or none, and shows bound factory names", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:repo-path-input"), { timeout: 15000 });
  expect(app.accessibility("id:repo-bind-factory-factory-1")).toMatchObject({ selected: true });

  const cases = [
    [null, "/tmp/alpha", "repo_alpha", "repo_alpha:factory-1", "绑定工厂：一号工厂 (factory-1)"],
    ["id:repo-bind-factory-factory-2", "/tmp/beta", "repo_beta", "repo_beta:factory-2", "绑定工厂：二号工厂 (factory-2)"],
    ["id:repo-bind-factory-none", "/tmp/locked", "repo_locked", "repo_locked:none", "未绑定工厂"],
  ] as const;
  for (const [bind, path, handle, logText, bindingText] of cases) {
    if (bind !== null) {
      await app.press(bind);
      expect(app.accessibility(bind)).toMatchObject({ selected: true });
    }
    await fillAndAttach(app, path);
    await app.waitUntil(() => app.texts("id:repo-attach-log").join("").includes(logText), { timeout: 10000 });
    await app.waitUntil(() => app.texts(`id:repo-binding-${handle}`).join("").includes(bindingText), { timeout: 10000 });
  }
});

test("groups mounted directories under each project with orchestrator counts and keeps unbound rows visible", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:repo-path-input"), { timeout: 15000 });

  await fillAndAttach(app, "/tmp/alpha");
  await app.waitUntil(() => app.shows("id:repo-row-repo_alpha"), { timeout: 10000 });
  await fillAndAttach(app, "/tmp/beta");
  await app.waitUntil(() => app.shows("id:repo-row-repo_beta"), { timeout: 10000 });
  await app.press("id:repo-bind-factory-none");
  await fillAndAttach(app, "/tmp/locked");
  await app.waitUntil(() => app.shows("id:repo-row-repo_locked"), { timeout: 10000 });
  expect(app.texts("id:repo-project-unbound").join("\n")).toContain("locked");

  await app.press("id:repo-bind-factory-factory-1");
  await app.waitUntil(() => app.texts("id:repo-project-counts-factory-1").join("").includes("2 目录"), { timeout: 10000 });
  const factory1Text = app.texts("id:repo-project-group-factory-1").join("\n");
  expect(factory1Text).toContain("alpha");
  expect(factory1Text).toContain("beta");
  expect(factory1Text).not.toContain("locked");
  expect(app.texts("id:repo-project-counts-factory-2").join("")).toContain("0 目录");

  const groupBox = app.layout("id:repo-project-group-factory-1")!;
  const alphaBox = app.layout("id:repo-row-repo_alpha")!;
  expect(alphaBox.y).toBeGreaterThanOrEqual(groupBox.y);
  expect(alphaBox.y + alphaBox.height).toBeLessThanOrEqual(groupBox.y + groupBox.height);

  await app.press("id:repo-detach-repo_beta");
  await app.waitUntil(() => !app.shows("id:repo-row-repo_beta"), { timeout: 10000 });
  expect(app.texts("id:repo-project-counts-factory-1").join("")).toContain("1 目录");

  await app.press("id:repo-attach-target-factory-2");
  expect(app.accessibility("id:repo-bind-factory-factory-2")).toMatchObject({ selected: true });
});

test("orphan bindings stay listed under unbound instead of disappearing from the panel", () => {
  const repo = { repoHandle: "r_orphan", displayName: "orphan", defaultBranch: "main", ignoresMstar: true, headCommit: "abc" };
  const grouped = groupMountedReposByProject({
    repos: [repo],
    factories: [{ id: "f-live", name: "在用项目" }],
    bindingFor: () => "f-deleted",
  });
  expect(grouped.groups).toHaveLength(1);
  expect(grouped.groups[0]!.repos).toEqual([]);
  expect(grouped.unboundRepos).toEqual([repo]);
});

test("new-project failure and missing launch capability report honestly without fabricating projects or orchestrators", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:repo-path-input"), { timeout: 15000 });

  await app.press("id:repo-create-project");
  await app.waitUntil(() => app.texts("id:repo-project-notice").join("").includes("请输入项目名称"), { timeout: 10000 });

  await app.paste("id:repo-new-project-input", { text: "新项目甲" });
  await app.press("id:repo-create-project");
  await app.waitUntil(() => app.texts("id:repo-project-notice").join("").includes("新建项目未完成"), { timeout: 10000 });
  expect(app.accessibility("id:repo-bind-factory-factory-1")).toMatchObject({ selected: true });
  expect(app.count("id:repo-project-counts-factory-1")).toBe(1);

  await app.press("id:repo-launch-orche-factory-1");
  await app.waitUntil(() => app.shows("id:repo-launch-draft-factory-1"), { timeout: 10000 });
  // 0-repo draft renders honest blocking copy and disables confirm instead of claiming project-level launch.
  expect(app.texts("id:repo-launch-empty-factory-1").join("")).toBe(ZERO_REPO_LAUNCH_COPY);
  expect(app.texts("id:repo-launch-draft-factory-1").join("\n")).not.toContain("未挂载目录，将按项目级工头发起");
  expect(app.enabled("id:repo-launch-confirm-factory-1")).toBe(false);
  // Opening the draft never fires launch by itself and reports no fake launch failure/success yet.
  expect(app.texts("id:repo-project-notice").join("")).not.toContain("一键新开工头暂不可用");
  expect(app.texts("id:repo-project-notice").join("")).not.toContain("已发起新开工头请求");

  // Once a repository is mounted for the project, confirm becomes enabled and reports missing capability honestly.
  await fillAndAttach(app, "/tmp/alpha");
  await app.waitUntil(() => app.shows("id:repo-row-repo_alpha"), { timeout: 10000 });
  await app.waitUntil(() => app.enabled("id:repo-launch-confirm-factory-1"), { timeout: 10000 });
  await app.press("id:repo-launch-confirm-factory-1");
  await app.waitUntil(
    () => app.texts("id:repo-project-notice").join("").includes("一键新开工头暂不可用"),
    { timeout: 10000 },
  );
  expect(app.texts("id:repo-project-counts-factory-1").join("")).toContain("0 工头");
  expect(FORBIDDEN_COPY.every((word) => !app.texts().join("\n").includes(word))).toBe(true);
});

test("resolveLaunchRepoHandle and executeLaunchOrche guard 0-repo launches and forward chosen repoHandle", async () => {
  const alpha = { repoHandle: "repo_alpha", displayName: "alpha", defaultBranch: "main", ignoresMstar: true, headCommit: "111" };
  const beta = { repoHandle: "repo_beta", displayName: "beta", defaultBranch: "develop", ignoresMstar: true, headCommit: "222" };

  expect(resolveLaunchRepoHandle([], null)).toBeNull();
  expect(resolveLaunchRepoHandle([alpha, beta], null)).toBe("repo_alpha");
  expect(resolveLaunchRepoHandle([alpha, beta], "repo_beta")).toBe("repo_beta");
  expect(resolveLaunchRepoHandle([alpha], "repo_beta")).toBe("repo_alpha");

  const calls: Array<{ factoryId: string; repoHandle?: string; task: string }> = [];
  const hub = {
    launchFactoryOrche: async (input: { factoryId: string; repoHandle?: string; task: string }) => {
      calls.push(input);
      return { ok: false as const, code: "INVALID_INPUT" as const, message: "当前工厂挂载了多个仓库（alpha、beta），请明确指定。" };
    },
  } as unknown as SingleProcessHub;

  const blockedZeroRepo = await executeLaunchOrche({
    hub,
    factoryId: "factory-1",
    repoHandle: null,
    task: "推进任务",
  });
  expect(blockedZeroRepo).toEqual({
    launched: false,
    clearDraft: false,
    notice: ZERO_REPO_LAUNCH_COPY,
  });
  expect(calls).toHaveLength(0);

  const chosenBeta = await executeLaunchOrche({
    hub,
    factoryId: "factory-1",
    repoHandle: "repo_beta",
    task: "联调 beta",
  });
  expect(calls).toEqual([{ factoryId: "factory-1", repoHandle: "repo_beta", task: "联调 beta" }]);
  expect(chosenBeta).toEqual({
    launched: false,
    clearDraft: false,
    notice: "当前工厂挂载了多个仓库（alpha、beta），请明确指定。",
  });
});

test("executeLaunchOrche catches a throwing fallback handler when launchFactoryOrche is absent", async () => {
  const result = await executeLaunchOrche({
    hub: {} as unknown as SingleProcessHub,
    factoryId: "factory-1",
    repoHandle: "repo_alpha",
    task: "推进任务",
    onFallbackLaunchOrche: () => {
      throw new Error("fallback boom");
    },
  });
  expect(result).toEqual({
    launched: false,
    clearDraft: false,
    notice: "新开工头请求失败，请稍后重试",
  });
});

test("explicitLaunchFailure maps refusal codes and raw statuses to Chinese notices without raw tokens", () => {
  const notices = [
    explicitLaunchFailure({ ok: false, code: "REPO_NOT_ATTACHED" }),
    explicitLaunchFailure({ ok: false, code: "INVALID_INPUT" }),
    explicitLaunchFailure({ ok: false, code: "WORKER_PROFILE_UNSUPPORTED" }),
    explicitLaunchFailure({ ok: false, code: "IO_FAILED" }),
    explicitLaunchFailure({ ok: false, code: "REPO_NOT_ATTACHED", message: "refused" }),
    explicitLaunchFailure({ ok: false, message: "REPO_NOT_ATTACHED" }),
    explicitLaunchFailure({ status: "refused" }),
    explicitLaunchFailure({ status: "failed", message: "failed" }),
    explicitLaunchFailure({ status: "blocked", ok: true }),
    explicitLaunchFailure({ status: "refused", code: "REPO_NOT_ATTACHED" }),
  ];
  expect(notices[0]).toBe("仓库尚未挂载，请先挂载仓库");
  expect(notices[1]).toBe("输入内容无效，请检查后重试");
  expect(notices[2]).toBe("不支持该 Worker 驱动配置");
  for (const notice of notices) {
    expect(notice).not.toBeNull();
    expect(notice!).toMatch(/[\u4e00-\u9fff]/);
    for (const token of ["REPO_NOT_ATTACHED", "INVALID_INPUT", "WORKER_PROFILE_UNSUPPORTED", "IO_FAILED", "refused", "failed", "blocked"]) {
      expect(notice).not.toContain(token);
    }
  }

  expect(explicitLaunchFailure({ status: "refused", message: "该工头已在启动中，请稍候" })).toBe("该工头已在启动中，请稍候");
  expect(explicitLaunchFailure({ ok: false, code: "INVALID_INPUT", message: "当前工厂挂载了多个仓库（alpha、beta），请先指定仓库。" })).toBe(
    "当前工厂挂载了多个仓库（alpha、beta），请先指定仓库。",
  );
  expect(explicitLaunchFailure({ ok: true, status: "started" })).toBeNull();
});

test("+ 新开工头 opens editable task and target directory draft and requires confirmation", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:repo-path-input"), { timeout: 15000 });
  await fillAndAttach(app, "/tmp/alpha");
  await app.waitUntil(() => app.shows("id:repo-row-repo_alpha"), { timeout: 10000 });
  await fillAndAttach(app, "/tmp/beta");
  await app.waitUntil(() => app.shows("id:repo-row-repo_beta"), { timeout: 10000 });

  await app.press("id:repo-launch-orche-factory-1");
  await app.waitUntil(() => app.shows("id:repo-launch-draft-factory-1"), { timeout: 10000 });
  // Default target directory is explicit and switchable; nothing launched on one click.
  expect(app.accessibility("id:repo-launch-dir-factory-1-repo_alpha")).toMatchObject({ selected: true });
  expect(app.accessibility("id:repo-launch-dir-factory-1-repo_beta")).toMatchObject({ selected: false });
  expect(app.texts("id:repo-project-notice").join("")).not.toContain("已发起新开工头请求");

  await app.press("id:repo-launch-dir-factory-1-repo_beta");
  expect(app.accessibility("id:repo-launch-dir-factory-1-repo_beta")).toMatchObject({ selected: true });
  expect(app.accessibility("id:repo-launch-dir-factory-1-repo_alpha")).toMatchObject({ selected: false });

  // Owner can edit task text; empty task disables confirm until filled.
  await app.clear("id:repo-launch-task-factory-1");
  expect(app.enabled("id:repo-launch-confirm-factory-1")).toBe(false);
  await app.paste("id:repo-launch-task-factory-1", { text: "联调 beta 分支验收" });
  expect(app.value("id:repo-launch-task-factory-1")).toBe("联调 beta 分支验收");
  expect(app.enabled("id:repo-launch-confirm-factory-1")).toBe(true);

  await app.press("id:repo-launch-cancel-factory-1");
  await app.waitUntil(() => !app.shows("id:repo-launch-draft-factory-1"), { timeout: 10000 });
  expect(app.texts("id:repo-project-notice").join("")).not.toContain("已发起新开工头请求");
});
