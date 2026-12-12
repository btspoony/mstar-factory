#!/usr/bin/env node
/**
 * Machine-check the approved r3 onboarding states. `fixtures/scenes.json` is the expected
 * state table; `index.html` stays the approved copy and is parsed only to prove they agree.
 * Standard library only: `node design-system/onboarding/validate.mjs`.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(ROOT, "fixtures", "scenes.json");
const INDEX = join(ROOT, "index.html");

const FIELDS = [
  "id",
  "stage",
  "title",
  "hint",
  "primaryAction",
  "busy",
  "stopLabel",
  "attention",
  "litFactory",
  "conversationReady",
  "dispatchReady",
];
const TIMER_FIELD = /(timer|delay|timeout|autoplay|replay|capture)/i;
const LIT_SCENES = new Set(["ok", "finish"]);
const ENTRY = /([A-Za-z][A-Za-z0-9]*):\[(\d),'([^']*)','([^']*)',(null|'([^']*)'),'([^']*)'(?:,'([^']*)','([^']*)')?\]/g;
const SIGNAL = /\$\('#signal'\)\.textContent=\[([^\]]*)\]\.includes\(id\)/;

const errors = [];
const check = (condition, message) => {
  if (!condition) errors.push(message);
};
const report = () => {
  if (errors.length > 0) {
    console.error(`FAIL ${errors.length} problem(s):`);
    for (const error of errors) console.error(`- ${error}`);
    process.exit(1);
  }
  console.log(`PASS ${scenes.length} scenes match index.html`);
};

let scenes;
try {
  scenes = JSON.parse(readFileSync(FIXTURE, "utf8"));
} catch (error) {
  console.error(`FAIL fixtures/scenes.json: ${error.message}`);
  process.exit(1);
}
if (!Array.isArray(scenes)) {
  console.error("FAIL fixtures/scenes.json: the fixture must be an array");
  process.exit(1);
}
check(scenes.length === 13, `expected 13 scenes, found ${scenes.length}`);

const ids = scenes.map((scene) => (scene !== null && typeof scene === "object" ? scene.id : undefined));
check(new Set(ids).size === ids.length, "scene ids must be unique");
check(ids.every((id) => typeof id === "string" && id.length > 0), "every scene needs a non-empty string id");

/* The approved copy: one `id:[stage,'title','hint',action,next,other?,back?]` entry per scene. */
const html = readFileSync(INDEX, "utf8");
const approved = new Map();
for (const match of html.matchAll(ENTRY)) {
  const [, id, stage, title, hint, action, actionText, , other] = match;
  approved.set(id, {
    stage: Number(stage),
    title,
    hint,
    primaryAction: action === "null" ? null : actionText,
    busy: action === "null",
    stopLabel: other ?? null,
  });
}
check(approved.size === 13, `index.html: expected 13 inline scenes, found ${approved.size}`);

const signal = SIGNAL.exec(html);
const attention = new Set(signal === null ? [] : [...signal[1].matchAll(/'([^']+)'/g)].map((item) => item[1]));
check(signal !== null, "index.html: the attention scene list was not found");

for (const scene of scenes) {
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
  check(typeof scene.hint === "string" && scene.hint.length > 0, `${id}: hint must be a non-empty string`);
  check(
    scene.primaryAction === null || (typeof scene.primaryAction === "string" && scene.primaryAction.length > 0),
    `${id}: primaryAction must be null or a non-empty string`,
  );
  check(typeof scene.busy === "boolean", `${id}: busy must be a boolean`);
  check(
    scene.stopLabel === null || (typeof scene.stopLabel === "string" && scene.stopLabel.length > 0),
    `${id}: stopLabel must be null or a non-empty string`,
  );
  check((scene.primaryAction === null) === scene.busy, `${id}: only a busy state has no primary action`);
  check(!scene.busy || scene.stopLabel !== null, `${id}: a busy state offers only its stop label`);
  check(scene.busy || scene.stopLabel === null, `${id}: a settled state has no stop label`);
  check(typeof scene.attention === "boolean", `${id}: attention must be a boolean`);
  check(typeof scene.litFactory === "boolean", `${id}: litFactory must be a boolean`);
  check(scene.litFactory === LIT_SCENES.has(id), `${id}: the factory lights only for ok and finish`);
  check(scene.attention === attention.has(id), `${id}: attention must match the approved signal list`);
  check(scene.conversationReady === false, `${id}: conversationReady must stay false`);
  check(scene.dispatchReady === false, `${id}: dispatchReady must stay false`);
  if (id === "finish") {
    check(scene.conversationReady === false, "finish: conversation must stay closed");
    check(scene.dispatchReady === false, "finish: dispatch must stay closed");
  }
}

check(ids.length === approved.size && ids.every((id) => approved.has(id)), "scene ids differ from index.html");
for (const [id, expected] of approved) {
  const actual = scenes.find((scene) => scene !== null && typeof scene === "object" && scene.id === id);
  if (actual === undefined) continue;
  for (const field of ["stage", "title", "hint", "primaryAction", "busy", "stopLabel"]) {
    check(actual[field] === expected[field], `${id}: ${field} differs from index.html`);
  }
  check(actual.attention === attention.has(id), `${id}: attention differs from index.html`);
  check(actual.litFactory === (expected.stage === 2), `${id}: litFactory differs from index.html`);
}

report();
