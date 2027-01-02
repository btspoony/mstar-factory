import { expect, test } from "nsh/test";
import { MINDCORE_ENV_KEYS } from "./factory-exec";
import { CODEX_READINESS_WAIT_MS } from "./hc-events";
import {
  buildMindcoreEnv,
  buildMultiOrcheLaunchSpecs,
  CANONICAL_LEAF_ROLES,
  CORE_ROLE_CARD_DEFS,
  DEFAULT_LEAF_ROLE_MODE,
  DEFAULT_WORK_TEMPLATE,
  mergeHerdrTemplates,
  parseHerdrTemplateMarkdown,
  parseStoredWorkTemplates,
  readWorkTemplatesFile,
  renderTeamDivisionGuidance,
  resolveEffectiveRoleEngine,
  resolveSessionPolicy,
  TASK_ROUTE_MAP,
  toWorkTemplateUiDto,
  validateTemplateEngines,
  type WorkTemplate,
} from "./work-templates";

const md = (...lines: string[]): string => lines.join("\n");

const SAMPLE_TEMPLATE: WorkTemplate = {
  id: "tpl-default",
  name: "Default Team",
  defaultEngine: "claude",
  roleEngines: {
    foreman: "codex",
    pm: "claude",
    mgr: "opencode",
    drt: "omp",
  },
  leafRoleMode: DEFAULT_LEAF_ROLE_MODE,
};

const MINDCORE = {
  authorityRoot: "/data/mindcore",
  journalDir: "/data/mindcore/journal",
  tenant: "local",
  mindId: "mind-f1",
} as const;

test("exports canonical 4-card role model, 12 leaf roles, and task route map", () => {
  expect(CORE_ROLE_CARD_DEFS.map((c) => `${c.id}:${c.sessionRole}:${c.label}`)).toEqual([
    "foreman:orche:工头",
    "pm:pm:项目经理",
    "mgr:mgr:验证管家",
    "drt:drt:执行席位",
  ]);
  expect(CANONICAL_LEAF_ROLES).toHaveLength(12);
  expect(DEFAULT_LEAF_ROLE_MODE).toBe("inherit-plugin");
  expect(TASK_ROUTE_MAP).toEqual({
    "small-fix": ["drt"],
    "standard-feature": ["pm", "mgr"],
    "large-iteration": ["pm", "mgr"],
    "research-audit": ["mgr"],
  });
});

test("resolveSessionPolicy enforces best practices without exposing raw CLI flags in UI DTOs", () => {
  expect(resolveSessionPolicy(SAMPLE_TEMPLATE, "foreman", "codex")).toEqual({
    sessionRole: "orche",
    engine: "codex",
    keep: true,
    noDaemon: true,
    readyWaitMs: CODEX_READINESS_WAIT_MS,
    isTemplateRun: false,
    extraArgs: ["--no-daemon"],
  });

  const claudeTplPolicy = resolveSessionPolicy({ templateName: "team-v1" }, "pm", "claude");
  expect(claudeTplPolicy).toMatchObject({
    isTemplateRun: true,
    keep: true,
    noDaemon: false,
    extraArgs: [],
  });

  const uiDtoJson = JSON.stringify(toWorkTemplateUiDto(SAMPLE_TEMPLATE));
  for (const flag of ["--keep", "--no-daemon", "/skill:"]) {
    expect(uiDtoJson).not.toContain(flag);
  }
});

test("buildMindcoreEnv enforces closed 5-key allowlist and rejects unsafe values", () => {
  const base = { ...MINDCORE, principalId: "orche-1" };
  const valid = buildMindcoreEnv(base);
  expect(valid.ok).toBe(true);
  if (valid.ok) {
    expect(Object.keys(valid.env)).toEqual([...MINDCORE_ENV_KEYS]);
  }

  for (const patch of [{ principalId: "" }, { authorityRoot: "/data/mindcore\nBAD=1" }]) {
    expect(buildMindcoreEnv({ ...base, ...patch })).toMatchObject({
      ok: false,
      code: "INVALID_MINDCORE_ENV",
    });
  }
});

test("parseHerdrTemplateMarkdown parses front matter and body read-only", () => {
  const content = md(
    "---",
    "name: mstar-foreman",
    'description: "Foreman orchestrator template"',
    "profile: codex",
    "role: orche",
    "tags:",
    "  - v03",
    "  - orchestrator",
    "---",
    "# System Prompt",
    "Coordinate delivery cleanly.",
  );
  const parsed = parseHerdrTemplateMarkdown("/Users/u/.config/herdr-core/templates/mstar-foreman.md", content);
  expect(parsed).toMatchObject({
    name: "mstar-foreman",
    description: "Foreman orchestrator template",
    profile: "codex",
    role: "orche",
    body: "# System Prompt\nCoordinate delivery cleanly.",
  });
  expect(parsed.frontMatter.tags).toEqual(["v03", "orchestrator"]);
});

test("validateTemplateEngines checks AGENT_CATALOG and optional live availability", () => {
  const okRes = validateTemplateEngines(SAMPLE_TEMPLATE, ["codex", "claude", "opencode", "omp"]);
  expect(okRes.ok).toBe(true);
  expect(okRes.catalogSize).toBeGreaterThanOrEqual(26);

  const missingRes = validateTemplateEngines(SAMPLE_TEMPLATE, ["codex", "claude"]);
  expect(missingRes.ok).toBe(false);
  expect(missingRes.unavailable).toEqual(["opencode", "omp"]);
});

test("DEFAULT_WORK_TEMPLATE exposes the canonical four-card omp fallback", () => {
  expect(DEFAULT_WORK_TEMPLATE).toEqual({
    id: "default",
    name: "默认工作安排",
    defaultEngine: "omp",
    roleEngines: { foreman: "omp", pm: "omp", mgr: "omp", drt: "omp" },
    leafRoleMode: "inherit-plugin",
  });
});

test("parseStoredWorkTemplates parses a valid envelope and rejects malformed input", () => {
  const raw = JSON.stringify({
    version: 1,
    dto: {
      id: "team-a",
      name: "Team A",
      cards: [
        { id: "foreman", label: "工头", engine: "claude" },
        { id: "pm", label: "研发", engine: "codex" },
        { id: "unknown", label: "?", engine: "omp" },
        { id: "mgr", label: "管理", engine: "bogus" },
      ],
      leafRoleMode: "override",
      leafRoles: [
        { role: "verifier", engine: "codex" },
        { role: "verifier", engine: "not-an-engine" },
        { role: "not-a-role", engine: "omp" },
      ],
    },
  });
  expect(parseStoredWorkTemplates(raw)).toEqual([
    {
      id: "team-a",
      name: "Team A",
      defaultEngine: "claude",
      roleEngines: { foreman: "claude", pm: "codex" },
      leafRoleMode: "override",
      leafOverrides: { verifier: "codex" },
    },
  ]);

  expect(parseStoredWorkTemplates(JSON.stringify({ version: 1, dto: { cards: [], leafRoles: [] } }))).toEqual([
    {
      id: "stored",
      name: "工作安排",
      defaultEngine: "omp",
      roleEngines: {},
      leafRoleMode: "inherit-plugin",
    },
  ]);

  for (const malformed of ["not json", JSON.stringify({ version: 1 }), JSON.stringify({ version: 1, dto: {} })]) {
    expect(parseStoredWorkTemplates(malformed)).toEqual([]);
  }
});

test("readWorkTemplatesFile returns [] for missing paths and parses injected content", async () => {
  expect(
    await readWorkTemplatesFile("/missing/work-templates.json", {
      readFile: async () => {
        throw new Error("ENOENT");
      },
    }),
  ).toEqual([]);

  const parsed = await readWorkTemplatesFile("/virtual/work-templates.json", {
    readFile: async () =>
      JSON.stringify({
        version: 1,
        dto: { name: "Injected", cards: [{ id: "foreman", engine: "omp" }], leafRoles: [] },
      }),
  });
  expect(parsed).toHaveLength(1);
  expect(parsed[0]).toMatchObject({ name: "Injected", defaultEngine: "omp" });
});

test("mergeHerdrTemplates parses front matter, skips duplicates and empty content", () => {
  const base: WorkTemplate[] = [
    {
      id: "stored",
      name: "Stored Team",
      defaultEngine: "claude",
      roleEngines: { foreman: "claude", pm: "codex" },
      leafRoleMode: "inherit-plugin",
    },
  ];
  const merged = mergeHerdrTemplates(base, [
    { name: "ignored.md", content: "" },
    {
      name: "mstar-foreman.md",
      content: md("---", "name: mstar-foreman", "profile: codex", "---", "# Foreman", "Coordinate delivery."),
    },
    {
      name: "mstar-foreman-copy.md",
      content: md("---", "name: mstar-foreman", "profile: omp", "---", "# Duplicate"),
    },
    {
      name: "no-profile.md",
      content: md("---", "name: no-profile", "profile: unknown-engine", "---", "# Body"),
    },
  ]);

  expect(merged.map((template) => template.id)).toEqual([
    "stored",
    "herdr:mstar-foreman",
    "herdr:no-profile",
  ]);
  expect(merged[1]).toEqual({
    id: "herdr:mstar-foreman",
    name: "mstar-foreman",
    templateName: "mstar-foreman",
    defaultEngine: "codex",
    roleEngines: { foreman: "codex", pm: "codex" },
    leafRoleMode: "inherit-plugin",
  });
  expect(merged[2]?.defaultEngine).toBe("claude");
});

test("buildMultiOrcheLaunchSpecs honors non-foreman roles, engines and leaf overrides", () => {
  const template: WorkTemplate = {
    ...SAMPLE_TEMPLATE,
    leafRoleMode: "override",
    leafOverrides: { "fullstack-dev": "omp" },
  };
  expect(resolveEffectiveRoleEngine(template, "foreman")).toBe("codex");
  expect(resolveEffectiveRoleEngine(template, "pm")).toBe("claude");
  expect(resolveEffectiveRoleEngine(template, "mgr")).toBe("opencode");
  expect(resolveEffectiveRoleEngine(template, "drt")).toBe("omp");
  expect(resolveEffectiveRoleEngine(template, "fullstack-dev")).toBe("omp");
  expect(resolveEffectiveRoleEngine(template, "research")).toBe("claude");
  expect(resolveEffectiveRoleEngine(template, "pm", "dsh")).toBe("dsh");

  const built = buildMultiOrcheLaunchSpecs({
    factoryId: "f1",
    template,
    mindcore: MINDCORE,
    instances: [
      {
        principalId: "p-pm",
        orderId: "o1",
        cellId: "c1",
        dispatchId: "o1/c1/1",
        repoHandle: "repo_1",
        task: "Plan work",
        role: "pm",
      },
      {
        principalId: "p-mgr",
        orderId: "o1",
        cellId: "c2",
        dispatchId: "o1/c2/1",
        repoHandle: "repo_1",
        task: "Audit work",
        role: "mgr",
      },
      {
        principalId: "p-drt-override",
        orderId: "o1",
        cellId: "c3",
        dispatchId: "o1/c3/1",
        repoHandle: "repo_1",
        task: "Fix bug",
        role: "drt",
        engine: "dsh",
      },
    ],
  });
  expect(built.ok).toBe(true);
  if (built.ok) {
    expect(built.specs.map((spec) => spec.workerProfile)).toEqual(["claude", "opencode", "dsh"]);
    expect(built.specs.map((spec) => spec.labels.session_role)).toEqual(["pm", "mgr", "drt"]);
  }
});

test("renderTeamDivisionGuidance includes roles, engines, model guidance and hc attachment note", () => {
  const withModel = renderTeamDivisionGuidance(SAMPLE_TEMPLATE, {
    modelPreference: { provider: "openai", modelId: "gpt-5" },
  });
  expect(withModel).toContain("foreman（工头 / session_role=orche）: codex");
  expect(withModel).toContain("pm（项目经理 / session_role=pm）: claude");
  expect(withModel).toContain("mgr（验证管家 / session_role=mgr）: opencode");
  expect(withModel).not.toContain("管理 / session_role=mgr");
  expect(withModel).not.toContain("研发 / session_role=pm");
  expect(withModel).toContain("codex");
  expect(withModel).toContain("openai/gpt-5");
  expect(withModel).toContain("hc run --parent");
  expect(withModel).toContain("inherit-plugin");

  const withoutModel = renderTeamDivisionGuidance({
    ...SAMPLE_TEMPLATE,
    leafRoleMode: "override",
    leafOverrides: { "qc-specialist": "claude" },
  });
  expect(withoutModel).toContain("qc-specialist=claude");
  expect(withoutModel).toContain("未设置模型偏好");
});

test("buildMultiOrcheLaunchSpecs binds concurrent orchestrators to one mindId with unique principalIds", () => {
  const built = buildMultiOrcheLaunchSpecs({
    factoryId: "f1",
    template: SAMPLE_TEMPLATE,
    mindcore: MINDCORE,
    instances: [
      {
        name: "orche-a",
        principalId: "orche-wt-a",
        orderId: "o1",
        cellId: "wt-a",
        dispatchId: "o1/wt-a/1",
        worktreeHandle: "wt_1",
        task: "Drive track A",
      },
      {
        name: "orche-b",
        principalId: "orche-wt-b",
        orderId: "o1",
        cellId: "wt-b",
        dispatchId: "o1/wt-b/1",
        worktreeHandle: "wt_2",
        task: "Drive track B",
      },
    ],
  });
  expect(built.ok).toBe(true);
  if (built.ok) {
    expect(built.specs).toHaveLength(2);
    expect(built.specs[0]?.mindcoreEnv?.MINDCORE_MIND_ID).toBe("mind-f1");
    expect(built.specs[1]?.mindcoreEnv?.MINDCORE_MIND_ID).toBe("mind-f1");
    expect(built.specs[0]?.mindcoreEnv?.MINDCORE_PRINCIPAL_ID).toBe("orche-wt-a");
    expect(built.specs[1]?.mindcoreEnv?.MINDCORE_PRINCIPAL_ID).toBe("orche-wt-b");
    expect(built.specs[0]?.labels.session_role).toBe("orche");
    expect(built.specs[0]?.keep).toBe(true);
    expect(built.specs[0]?.extraArgs).toEqual(["--no-daemon"]);
  }

  const dup = buildMultiOrcheLaunchSpecs({
    factoryId: "f1",
    template: SAMPLE_TEMPLATE,
    mindcore: MINDCORE,
    instances: [
      { principalId: "same", orderId: "o1", cellId: "c1", dispatchId: "d1", repoHandle: "repo_1", task: "A" },
      { principalId: "same", orderId: "o1", cellId: "c2", dispatchId: "d2", repoHandle: "repo_1", task: "B" },
    ],
  });
  expect(dup).toMatchObject({ ok: false, code: "INVALID_INPUT" });
});
