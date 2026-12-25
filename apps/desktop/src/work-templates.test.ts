import { expect, test } from "nsh/test";
import { MINDCORE_ENV_KEYS } from "./factory-exec";
import { CODEX_READINESS_WAIT_MS } from "./hc-events";
import {
  buildMindcoreEnv,
  buildMultiOrcheLaunchSpecs,
  CANONICAL_LEAF_ROLES,
  CORE_ROLE_CARD_DEFS,
  DEFAULT_LEAF_ROLE_MODE,
  parseHerdrTemplateMarkdown,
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
