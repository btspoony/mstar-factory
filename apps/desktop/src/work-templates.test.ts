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
  resolveSessionPolicy,
  TASK_ROUTE_MAP,
  toWorkTemplateUiDto,
  validateTemplateEngines,
  type WorkTemplate,
} from "./work-templates";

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

test("exports canonical 4-card role model, 12 leaf roles, and task route map", () => {
  expect(CORE_ROLE_CARD_DEFS.map((c) => `${c.id}:${c.sessionRole}:${c.label}`)).toEqual([
    "foreman:orche:工头",
    "pm:pm:研发",
    "mgr:mgr:管理",
    "drt:drt:专家",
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
  const codexPolicy = resolveSessionPolicy(SAMPLE_TEMPLATE, "foreman", "codex");
  expect(codexPolicy).toEqual({
    sessionRole: "orche",
    engine: "codex",
    keep: true,
    noDaemon: true,
    readyWaitMs: CODEX_READINESS_WAIT_MS,
    isTemplateRun: false,
    extraArgs: ["--no-daemon"],
  });

  const claudeTplPolicy = resolveSessionPolicy({ templateName: "team-v1" }, "pm", "claude");
  expect(claudeTplPolicy.isTemplateRun).toBe(true);
  expect(claudeTplPolicy.keep).toBe(true);
  expect(claudeTplPolicy.noDaemon).toBe(false);
  expect(claudeTplPolicy.extraArgs).toEqual([]);

  const uiDtoJson = JSON.stringify(toWorkTemplateUiDto(SAMPLE_TEMPLATE));
  expect(uiDtoJson).not.toContain("--keep");
  expect(uiDtoJson).not.toContain("--no-daemon");
  expect(uiDtoJson).not.toContain("/skill:");
});

test("buildMindcoreEnv enforces closed 5-key allowlist and rejects unsafe values", () => {
  const valid = buildMindcoreEnv({
    authorityRoot: "/data/mindcore",
    journalDir: "/data/mindcore/journal",
    tenant: "local",
    mindId: "mind-f1",
    principalId: "orche-1",
  });
  expect(valid.ok).toBe(true);
  if (valid.ok) {
    expect(Object.keys(valid.env)).toEqual([...MINDCORE_ENV_KEYS]);
  }

  expect(
    buildMindcoreEnv({
      authorityRoot: "/data/mindcore",
      journalDir: "/data/mindcore/journal",
      tenant: "local",
      mindId: "mind-f1",
      principalId: "",
    }),
  ).toMatchObject({ ok: false, code: "INVALID_MINDCORE_ENV" });

  expect(
    buildMindcoreEnv({
      authorityRoot: "/data/mindcore\nBAD=1",
      journalDir: "/data/mindcore/journal",
      tenant: "local",
      mindId: "mind-f1",
      principalId: "orche-1",
    }),
  ).toMatchObject({ ok: false, code: "INVALID_MINDCORE_ENV" });
});

test("parseHerdrTemplateMarkdown parses front matter and body read-only", () => {
  const md = [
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
  ].join("\n");

  const parsed = parseHerdrTemplateMarkdown("/Users/u/.config/herdr-core/templates/mstar-foreman.md", md);
  expect(parsed.name).toBe("mstar-foreman");
  expect(parsed.description).toBe("Foreman orchestrator template");
  expect(parsed.profile).toBe("codex");
  expect(parsed.role).toBe("orche");
  expect(parsed.frontMatter.tags).toEqual(["v03", "orchestrator"]);
  expect(parsed.body).toBe("# System Prompt\nCoordinate delivery cleanly.");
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
  const parsed = parseStoredWorkTemplates(raw);
  expect(parsed).toHaveLength(1);
  expect(parsed[0]).toEqual({
    id: "team-a",
    name: "Team A",
    defaultEngine: "claude",
    roleEngines: { foreman: "claude", pm: "codex" },
    leafRoleMode: "override",
    leafOverrides: { verifier: "codex" },
  });

  const defaults = parseStoredWorkTemplates(
    JSON.stringify({ version: 1, dto: { cards: [], leafRoles: [] } }),
  );
  expect(defaults).toEqual([
    {
      id: "stored",
      name: "工作安排",
      defaultEngine: "omp",
      roleEngines: {},
      leafRoleMode: "inherit-plugin",
    },
  ]);

  expect(parseStoredWorkTemplates("not json")).toEqual([]);
  expect(parseStoredWorkTemplates(JSON.stringify({ version: 1 }))).toEqual([]);
  expect(parseStoredWorkTemplates(JSON.stringify({ version: 1, dto: {} }))).toEqual([]);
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
  expect(parsed[0]?.name).toBe("Injected");
  expect(parsed[0]?.defaultEngine).toBe("omp");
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
    {
      name: "ignored.md",
      content: "",
    },
    {
      name: "mstar-foreman.md",
      content: [
        "---",
        "name: mstar-foreman",
        "profile: codex",
        "---",
        "# Foreman",
        "Coordinate delivery.",
      ].join("\n"),
    },
    {
      name: "mstar-foreman-copy.md",
      content: ["---", "name: mstar-foreman", "profile: omp", "---", "# Duplicate"].join("\n"),
    },
    {
      name: "no-profile.md",
      content: ["---", "name: no-profile", "profile: unknown-engine", "---", "# Body"].join("\n"),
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

test("buildMultiOrcheLaunchSpecs binds concurrent orchestrators to one mindId with unique principalIds", () => {
  const built = buildMultiOrcheLaunchSpecs({
    factoryId: "f1",
    template: SAMPLE_TEMPLATE,
    mindcore: {
      authorityRoot: "/data/mindcore",
      journalDir: "/data/mindcore/journal",
      tenant: "local",
      mindId: "mind-f1",
    },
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
    mindcore: {
      authorityRoot: "/data/mindcore",
      journalDir: "/data/mindcore/journal",
      tenant: "local",
      mindId: "mind-f1",
    },
    instances: [
      {
        principalId: "same",
        orderId: "o1",
        cellId: "c1",
        dispatchId: "d1",
        repoHandle: "repo_1",
        task: "A",
      },
      {
        principalId: "same",
        orderId: "o1",
        cellId: "c2",
        dispatchId: "d2",
        repoHandle: "repo_1",
        task: "B",
      },
    ],
  });
  expect(dup).toMatchObject({ ok: false, code: "INVALID_INPUT" });
});
