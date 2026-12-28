import { expect, open, test, type App } from "nsh/test";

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
