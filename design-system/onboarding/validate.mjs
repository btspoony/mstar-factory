#!/usr/bin/env node
/**
 * Machine-check the r3 guided onboarding reference and its derived fixture.
 * `index.html` embeds the canonical scene table (`<script type="application/json" id="scenes">`);
 * `fixtures/scenes.json` is derived from it (`node design-system/onboarding/validate.mjs --generate`)
 * and verified here against both the source HTML and r3 brief-copy + r2 interaction invariants.
 * Standard library only: `node design-system/onboarding/validate.mjs [--generate]`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(ROOT, "fixtures", "scenes.json");
const INDEX = join(ROOT, "index.html");
const GENERATE = process.argv.includes("--generate");

const FIELDS = [
  "id",
  "label",
  "stage",
  "title",
  "engine",
  "engineSelectorVisible",
  "engineSwitchVisible",
  "rows",
  "nodeTickProof",
  "guide",
  "createProfileAction",
  "message",
  "primaryAction",
  "secondaryAction",
  "busy",
  "stopLabel",
  "attention",
  "recheckOnReturn",
  "closeBehavior",
  "settingsVisible",
  "litFactory",
  "conversationReady",
  "dispatchReady",
];
const ROW_STATES = new Set(["idle", "working", "done", "action", "uncertain"]);
const GUIDE_KINDS = new Set([
  "install",
  "incompatible",
  "profile-missing",
  "profile-unsafe",
  "account-auth",
  "recovery",
  "stopped",
]);
const NODE_TICK_PROOFS = new Set(["none", "independent-node-version", "paired-runtime"]);
const TIMER_FIELD = /(timer|delay|timeoutMs|autoplay|replay|capture)/i;
const BANNED_COMMAND = /\b(sudo|command\s+-v|node\s+--version|dsh\s+--version)\b/i;
const BANNED_COPY = /(不会安装软件|不会改动你的配置|不会安装、升级|Host ready|Not migrated|Host pending|控制台与更新|收起指引)/;
const PERSONAL_OR_SECRET_PATH = /(\/Users\/|~\/Library|~\/\.dsh|\.credentials\.yaml)/i;
const REQUIRED_IDS = [
  "check-node",
  "check-dsh",
  "missing-node",
  "missing-both",
  "missing-dsh",
  "unsupported-node",
  "unsupported-dsh",
  "profile-missing",
  "profile-unsafe",
  "timeout",
  "unverified",
  "stopped-node",
  "stopped-dsh",
  "env-passed",
  "login",
  "checking-account",
  "account-stopped",
  "expired",
  "ready",
  "hub",
  "settings",
];
const LIT_SCENES = new Set(["ready", "hub", "settings"]);
const POST_SETUP_SCENES = new Set(["hub", "settings"]);
const INSTALL_RECHECK_SCENES = new Set(["missing-node", "missing-both", "missing-dsh"]);
const NODE_BLOCKED_SCENES = new Set([
  "check-node",
  "missing-node",
  "missing-both",
  "unsupported-node",
  "unverified",
  "stopped-node",
]);

const errors = [];
const check = (condition, message) => {
  if (!condition) errors.push(message);
};

const html = readFileSync(INDEX, "utf8");
const scriptMatch = html.match(/<script\s+type="application\/json"\s+id="scenes">([\s\S]*?)<\/script>/);
if (!scriptMatch) {
  console.error('FAIL index.html: missing <script type="application/json" id="scenes">');
  process.exit(1);
}

let derived;
try {
  derived = JSON.parse(scriptMatch[1]);
} catch (error) {
  console.error(`FAIL index.html scenes JSON: ${error.message}`);
  process.exit(1);
}
if (!Array.isArray(derived)) {
  console.error("FAIL index.html: embedded scenes must be an array");
  process.exit(1);
}

if (GENERATE) {
  writeFileSync(FIXTURE, `${JSON.stringify(derived, null, 2)}\n`, "utf8");
}

let fixture;
try {
  fixture = JSON.parse(readFileSync(FIXTURE, "utf8"));
} catch (error) {
  console.error(`FAIL fixtures/scenes.json: ${error.message}`);
  process.exit(1);
}
if (!Array.isArray(fixture)) {
  console.error("FAIL fixtures/scenes.json: the fixture must be an array");
  process.exit(1);
}

check(
  html.includes('content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'"'),
  "index.html: strict offline CSP meta is required",
);
check(
  html.includes('<canvas id="sky" width="360" height="142" aria-hidden="true"></canvas>'),
  "index.html: must preserve the 360x142 pixel factory illustration canvas",
);
check(
  html.includes('<aside aria-label="独立预览控制（非产品界面）">'),
  "index.html: preview controls must be separated in a labelled non-product aside",
);
check(
  html.includes('id="scroll-body"'),
  "index.html: constrained viewport must use a single scroll container above the fixed footer",
);
check(
  html.includes("Copyright (c) 2026 DesignMe") && html.includes("Step Loader") && html.includes("Status Pill"),
  "index.html: Settings notice must credit Step Loader and Status Pill and preserve the DesignMe MIT notice",
);
check(!BANNED_COPY.test(html), "index.html: contains retired negative-assurance, developer-drawer or standalone 收起指引 copy");
check(
  html.includes("工厂引擎") && html.includes("更换引擎") && html.includes("创建 Foreman 配置"),
  "index.html: must render inline 工厂引擎 selector, account 更换引擎, and explicit 创建 Foreman 配置",
);
const engineOptions = [...html.matchAll(/role="option"[^>]*data-engine="([^"]+)"/g)].map((m) => m[1]);
check(
  engineOptions.length === 2 && engineOptions.every((id) => id === "dsh"),
  `index.html: engine listboxes must expose only the single real DSH option, found [${engineOptions.join(", ")}]`,
);
check(
  html.includes("DeepSeek Harness") && html.includes("复制失败"),
  "index.html: must name DeepSeek Harness in the engine option and handle copy failure feedback",
);
check(
  !html.includes("navigator.clipboard.read") && !html.includes("Clipboard.read"),
  "index.html: must never read the clipboard",
);

const ids = fixture.map((scene) => (scene !== null && typeof scene === "object" ? scene.id : undefined));
check(new Set(ids).size === ids.length, "scene ids must be unique");
check(ids.length === REQUIRED_IDS.length, `expected ${REQUIRED_IDS.length} scenes, found ${ids.length}`);
for (const id of REQUIRED_IDS) {
  check(ids.includes(id), `missing required scene "${id}"`);
}

for (const scene of fixture) {
  if (scene === null || typeof scene !== "object" || Array.isArray(scene)) {
    errors.push("every scene must be an object");
    continue;
  }
  const id = scene.id;
  const keys = Object.keys(scene);
  for (const field of FIELDS) check(keys.includes(field), `${id}: missing field "${field}"`);
  for (const key of keys) {
    check(FIELDS.includes(key), `${id}: unexpected field "${key}"`);
    check(!TIMER_FIELD.test(key), `${id}: timer/replay field "${key}" is not allowed`);
  }
  check(scene.stage === 0 || scene.stage === 1 || scene.stage === 2, `${id}: stage must be 0, 1 or 2`);
  check(typeof scene.title === "string" && scene.title.length > 0, `${id}: title must be a non-empty string`);
  check(typeof scene.label === "string" && scene.label.length > 0, `${id}: label must be a non-empty string`);
  check(
    scene.engine?.id === "dsh" &&
      scene.engine?.label === "DSH" &&
      scene.engine?.fullName === "DeepSeek Harness",
    `${id}: shipped engine must be the single real DSH / DeepSeek Harness option`,
  );
  check(
    scene.engineSelectorVisible === (scene.stage === 0),
    `${id}: inline 工厂引擎 selector is shown on environment stage only`,
  );
  check(
    scene.engineSwitchVisible === (scene.stage === 1),
    `${id}: 更换引擎 affordance is shown on account stage only`,
  );
  check(NODE_TICK_PROOFS.has(scene.nodeTickProof), `${id}: invalid nodeTickProof "${scene.nodeTickProof}"`);
  check(Array.isArray(scene.rows), `${id}: rows must be an array`);
  // A scene missing rows or guide has already failed the presence checks above; these guards keep
  // the whole FAIL list printable instead of dying on the first property access.
  const rows = Array.isArray(scene.rows) ? scene.rows : [];
  const guide =
    scene.guide !== null && typeof scene.guide === "object" && !Array.isArray(scene.guide) ? scene.guide : null;
  check(scene.guide === null || guide !== null, `${id}: guide must be an object or null`);
  check(typeof scene.busy === "boolean", `${id}: busy must be a boolean`);
  check(typeof scene.attention === "boolean", `${id}: attention must be a boolean`);
  check(typeof scene.recheckOnReturn === "boolean", `${id}: recheckOnReturn must be a boolean`);
  check(typeof scene.settingsVisible === "boolean", `${id}: settingsVisible must be a boolean`);
  check(typeof scene.litFactory === "boolean", `${id}: litFactory must be a boolean`);

  if (scene.stage === 0) {
    check(rows.length > 0, `${id}: stage 0 must render adapter-owned ordered rows`);
    for (const row of rows) {
      check(typeof row.id === "string" && row.id.length > 0, `${id}: each row needs a non-empty id`);
      check(typeof row.name === "string" && row.name.length > 0, `${id}: row "${row.id}" needs a self-contained name`);
      check(
        typeof row.purpose === "string" && row.purpose.length > 0,
        `${id}: row "${row.id}" needs a self-contained concise purpose`,
      );
      check(ROW_STATES.has(row.state), `${id}: row "${row.id}" has invalid state "${row.state}"`);
      check(
        typeof row.a11yStatus === "string" && row.a11yStatus.length > 0,
        `${id}: row "${row.id}" needs a non-color accessible status`,
      );
      if (row.state === "done") {
        check(
          row.label === null || /^v?\d+\.\d+\.\d+/.test(row.label),
          `${id}: passed row "${row.id}" must show ✓ only or a helpful version, never redundant 已通过 (got ${JSON.stringify(row.label)})`,
        );
        check(
          row.label === null || !row.label.includes("已通过"),
          `${id}: passed row "${row.id}" must not echo 已通过 next to tick`,
        );
      } else {
        check(
          typeof row.label === "string" && row.label.length > 0,
          `${id}: non-passed row "${row.id}" needs a concise textual status`,
        );
      }
    }
    const [nodeRow, dshRow] = rows;
    check(nodeRow?.id === "node" && dshRow?.id === "dsh", `${id}: DSH adapter rows are ordered node then dsh`);
    if (NODE_BLOCKED_SCENES.has(id)) {
      check(nodeRow?.state !== "done", `${id}: Node must not tick without verified compatible evidence`);
      check(dshRow?.state === "idle", `${id}: DSH must remain idle while Node is not verified`);
      check(scene.nodeTickProof === "none", `${id}: nodeTickProof must be "none" when Node is not verified`);
    } else if (id === "missing-dsh") {
      check(nodeRow?.state === "done", "missing-dsh: Node must tick when independently proven compatible");
      check(
        scene.nodeTickProof === "independent-node-version",
        'missing-dsh: Node tick must be backed by "independent-node-version" proof',
      );
      check(dshRow?.state === "action", "missing-dsh: DSH must stay in action state");
    } else {
      check(nodeRow?.state === "done", `${id}: Node must be done before DSH check or recovery`);
      check(scene.nodeTickProof === "paired-runtime", `${id}: expected paired-runtime proof`);
    }
  } else {
    check(rows.length === 0, `${id}: non-environment stages must not render environment rows`);
  }

  if (id === "login" || id === "expired") {
    check(
      guide !== null && guide.kind === "account-auth",
      `${id}: account sign-in/expiry must include dedicated account-auth guidance`,
    );
  }
  if (typeof scene.message === "string") {
    check(!PERSONAL_OR_SECRET_PATH.test(scene.message), `${id}: message must not expose personal or credential paths`);
    check(!BANNED_COPY.test(scene.message), `${id}: message contains retired copy`);
  }

  check(
    scene.createProfileAction === (id === "profile-missing" ? "创建 Foreman 配置" : null),
    `${id}: 创建 Foreman 配置 is allowed ONLY on profile-missing (never on profile-unsafe or other states)`,
  );

  if (guide !== null) {
    const g = guide;
    check(GUIDE_KINDS.has(g.kind), `${id}: invalid guide.kind "${g.kind}"`);
    check(!("purpose" in g) && !("heading" in g), `${id}: guide must not add a repeated heading/purpose paragraph`);
    if (g.kind === "account-auth") {
      check(g.row === null, `${id}: account-auth guidance must not target an environment row`);
      check(g.toggle === null, `${id}: account-auth guidance does not use a row toggle`);
    } else {
      check(
        rows.some((row) => row.id === g.row),
        `${id}: guide.row "${g.row}" must match an active row in the scene`,
      );
      check(typeof g.toggle === "string" && g.toggle.length > 0, `${id}: guide.toggle must be non-empty`);
    }
    check(Array.isArray(g.steps) && g.steps.length > 0, `${id}: guide.steps must be a non-empty array`);
    const steps = Array.isArray(g.steps) ? g.steps : [];
    const commands = steps.map((step) => step.command).filter((cmd) => typeof cmd === "string" && cmd.length > 0);
    for (const step of steps) {
      check(typeof step.text === "string" && step.text.length > 0, `${id}: every guide step needs one action line`);
      check(!("explain" in step) && !("title" in step), `${id}: steps must be one action line without heading+description pair`);
      check(!BANNED_COPY.test(step.text), `${id}: guide step contains banned copy`);
      check(!PERSONAL_OR_SECRET_PATH.test(step.text), `${id}: guide step must not expose personal or credential paths`);
      if (step.command) {
        check(!BANNED_COMMAND.test(step.command), `${id}: command "${step.command}" uses banned sudo or self-diagnosis`);
        check(
          !PERSONAL_OR_SECRET_PATH.test(step.command),
          `${id}: command "${step.command}" must not expose personal or credential paths`,
        );
      }
    }
    if (g.kind === "install") {
      check(commands.length === 1, `${id}: install guidance must expose exactly one verified command`);
      if (g.row === "node") {
        check(
          commands[0] === 'open "https://nodejs.org/dist/v24.23.0/"',
          `${id}: Node install command must match verified pkg download directory`,
        );
      }
      if (g.row === "dsh") {
        check(
          commands[0] === "npm install -g @deepseek-ai/dsh@0.3.0-rc.1",
          `${id}: DSH install command must match verified pinned global install`,
        );
        check(
          steps.some((step) => step.text.includes("全局安装")),
          `${id}: DSH install step must state global install scope clearly`,
        );
      }
    }
    if (g.kind === "incompatible") {
      check(
        steps.some((step) => step.text.includes("影响")),
        `${id}: incompatible-version guidance must explain impact on existing setups`,
      );
    }
    if (g.kind === "profile-missing") {
      check(commands.length === 0, `${id}: profile-missing uses explicit 创建 Foreman 配置 without shell commands`);
    }
    if (g.kind === "profile-unsafe") {
      check(commands.length === 0, `${id}: profile-unsafe preserves existing entries without install/repair commands`);
      check(
        steps.some((step) => step.text.includes("保留") && step.text.includes("不会")),
        `${id}: profile-unsafe must explicitly state existing data is preserved without overwrite/repair`,
      );
    }
    if (g.kind === "account-auth") {
      check(commands.length === 1, `${id}: account-auth guidance must include one dedicated dsh web command`);
      const authCmd = commands[0] ?? "";
      check(
        authCmd.includes("foreman/workspace") &&
          authCmd.includes("HOME=") &&
          authCmd.includes("DSH_HOME=") &&
          authCmd.endsWith("dsh web") &&
          authCmd.trim() !== "dsh web",
        `${id}: account-auth command must scope dedicated workspace, HOME and DSH_HOME (never bare dsh web)`,
      );
      check(
        steps.some((step) => step.text.includes("浏览器") && step.text.includes("身份")),
        `${id}: account-auth guidance must instruct confirming identity and authorizing in the browser`,
      );
    }
    if (g.kind === "recovery" || g.kind === "stopped") {
      check(commands.length === 0, `${id}: ${g.kind} guidance must not include an install or diagnostic command`);
    }
    if (id === "timeout") {
      check(g.kind === "recovery", "timeout: must route to recovery, never install");
    }
  }

  check(
    scene.recheckOnReturn === INSTALL_RECHECK_SCENES.has(id),
    `${id}: recheckOnReturn is allowed only while installation guidance is visible`,
  );

  if (scene.busy) {
    check(scene.primaryAction === null, `${id}: busy state must not expose a primary action`);
    check(scene.stopLabel === "停止检查", `${id}: busy state must expose 停止检查`);
  } else {
    check(scene.stopLabel === null, `${id}: settled state must not expose stopLabel`);
    if (id === "settings") {
      check(scene.primaryAction === null && scene.secondaryAction === "返回 Hub", "settings: must offer 返回 Hub");
    } else if (id === "profile-missing") {
      check(
        scene.primaryAction === "创建 Foreman 配置" && scene.secondaryAction === "重新检查",
        "profile-missing: must expose explicit 创建 Foreman 配置 and 重新检查",
      );
    } else {
      check(typeof scene.primaryAction === "string" && scene.primaryAction.length > 0, `${id}: needs primaryAction`);
    }
  }

  check(scene.litFactory === LIT_SCENES.has(id), `${id}: factory lights only on stage 2 completion states`);
  check(
    scene.closeBehavior === (POST_SETUP_SCENES.has(id) ? "hide-hub" : "quit-with-pet"),
    `${id}: closeBehavior must be quit-with-pet before completion and hide-hub after`,
  );
  check(
    scene.settingsVisible === POST_SETUP_SCENES.has(id),
    `${id}: Settings may be visible only after setup completes`,
  );
  check(scene.conversationReady === false, `${id}: conversationReady must stay false`);
  check(scene.dispatchReady === false, `${id}: dispatchReady must stay false`);
}

check(
  JSON.stringify(fixture) === JSON.stringify(derived),
  "fixtures/scenes.json differs from index.html (run `node design-system/onboarding/validate.mjs --generate`)",
);

if (errors.length > 0) {
  console.error(`FAIL ${errors.length} problem(s):`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}
console.log(`PASS ${fixture.length} guided onboarding r3 scenes match index.html and invariants`);
