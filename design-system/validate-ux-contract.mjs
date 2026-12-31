#!/usr/bin/env node
/**
 * Strict static validator for design-system/ux-contract.json.
 * Node built-ins only. Exits non-zero on any missing, unknown or drifted field
 * and prints coverage counts on success.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const EXPECTED_SCHEMA_VERSION = 1;
export const EXPECTED_DESIGNME_COMMIT = "4af23ba27e97c8df09dd8acde2e8dd5f71e11771";
export const EXPECTED_STATE_RULES = [
  ["queued", "queued", false, false, "none", false, false],
  ["working", "working", false, false, "live-indicator", true, true],
  ["waiting-human", "waiting", false, true, "none", false, true],
  ["blocked", "blocked", false, true, "none", false, false],
  ["reviewing", "reviewing", false, true, "none", false, false],
  ["complete", "terminal", true, false, "settle-once", false, false],
  ["stopped", "terminal", true, false, "none", false, false],
];
export const EXPECTED_STATE_IDS = EXPECTED_STATE_RULES.map(([id]) => id);
export const EXPECTED_COMPONENTS = [
  ["status-pill", "ListFallbackView", "adopted"],
  ["step-loader", "OnboardingView", "candidate"],
  ["approval-queue", "ForemanConsole", "adopted"],
  ["decision-prompt", "L2DecisionCard", "adopted"],
  ["composer", "HubAssistantPanel", "adopted"],
  ["reasoning-trail", "NodeInspectorDrawer", "adopted"],
];
export const EXPECTED_PERMISSION_FIELDS = [
  "action",
  "target",
  "scope",
  "effect",
  "risk",
  "durationOrExpiry",
  "revocation",
  "reversibleAlternative",
];
export const EXPECTED_REPLY_KEY = ["factoryId", "decisionId", "turnId"];


const ID_PATTERN = /^[a-z][a-z0-9-]*$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);

function requireKeys(value, keys, path, errors) {
  if (!isObject(value)) {
    errors.push(`${path}: must be an object`);
    return false;
  }
  for (const key of keys) {
    if (!(key in value)) errors.push(`${path}.${key}: missing`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) errors.push(`${path}.${key}: unknown field`);
  }
  return true;
}

function requireHttpsUrl(value, path, errors) {
  if (typeof value !== "string" || value.length === 0) {
    errors.push(`${path}: must be a non-empty https URL`);
    return;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") errors.push(`${path}: must use https`);
  } catch {
    errors.push(`${path}: must be a valid URL`);
  }
}

function requireBoolean(value, path, expected, errors) {
  if (value !== expected) {
    errors.push(`${path}: must be ${expected}`);
  }
}

function requireDuration(value, path, max, errors) {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > max) {
    errors.push(`${path}: must be an integer between 0 and ${max}`);
  }
}

export function validateUxContract(contract) {
  const errors = [];
  const counts = {
    principles: 0,
    runStates: 0,
    components: 0,
    decisions: 0,
    progress: 0,
    permissionFields: 0,
    motion: 0,
  };

  if (!requireKeys(
    contract,
    ["schemaVersion", "source", "principles", "runStates", "decisions", "progress", "permissions", "motion", "disclosure", "components"],
    "contract",
    errors,
  )) {
    return { ok: false, errors, counts };
  }

  if (contract.schemaVersion !== EXPECTED_SCHEMA_VERSION) {
    errors.push(`schemaVersion: must be ${EXPECTED_SCHEMA_VERSION}`);
  }

  if (requireKeys(contract.source, ["research", "designMe"], "source", errors)) {
    if (requireKeys(contract.source.research, ["title", "url", "date"], "source.research", errors)) {
      if (typeof contract.source.research.title !== "string" || contract.source.research.title.trim().length === 0) {
        errors.push("source.research.title: must be a non-empty string");
      }
      requireHttpsUrl(contract.source.research.url, "source.research.url", errors);
      if (typeof contract.source.research.date !== "string" || !DATE_PATTERN.test(contract.source.research.date)) {
        errors.push("source.research.date: must be YYYY-MM-DD");
      }
    }
    if (requireKeys(contract.source.designMe, ["name", "url", "commit", "license"], "source.designMe", errors)) {
      if (contract.source.designMe.name !== "DesignMe") errors.push("source.designMe.name: must be DesignMe");
      requireHttpsUrl(contract.source.designMe.url, "source.designMe.url", errors);
      if (
        typeof contract.source.designMe.commit !== "string" ||
        !SHA_PATTERN.test(contract.source.designMe.commit)
      ) {
        errors.push("source.designMe.commit: must be a 40-character lowercase hex SHA");
      } else if (contract.source.designMe.commit !== EXPECTED_DESIGNME_COMMIT) {
        errors.push(`source.designMe.commit: must equal pinned SHA ${EXPECTED_DESIGNME_COMMIT}`);
      }
      if (contract.source.designMe.license !== "MIT") errors.push("source.designMe.license: must be MIT");
    }
  }

  if (!Array.isArray(contract.principles)) {
    errors.push("principles: must be an array");
  } else {
    counts.principles = contract.principles.length;
    if (contract.principles.length < 14) errors.push("principles: expected at least 14 principles");
    const seen = new Set();
    contract.principles.forEach((principle, index) => {
      const path = `principles[${index}]`;
      if (!requireKeys(principle, ["id", "text"], path, errors)) return;
      if (typeof principle.id !== "string" || !ID_PATTERN.test(principle.id)) {
        errors.push(`${path}.id: must be a kebab-case id`);
      } else if (seen.has(principle.id)) {
        errors.push(`${path}.id: duplicate id "${principle.id}"`);
      } else {
        seen.add(principle.id);
      }
      if (typeof principle.text !== "string" || principle.text.trim().length === 0) {
        errors.push(`${path}.text: must be a non-empty string`);
      }
    });
  }

  if (!Array.isArray(contract.runStates)) {
    errors.push("runStates: must be an array");
  } else {
    counts.runStates = contract.runStates.length;
    const seen = new Set();
    const stateKeys = ["id", "label", "kind", "terminal", "requiresAction", "allowedMotion", "activityAllowed", "stopAllowed", "requiredText"];
    contract.runStates.forEach((state, index) => {
      const path = `runStates[${index}]`;
      if (!requireKeys(state, stateKeys, path, errors)) return;
      if (typeof state.id !== "string" || !ID_PATTERN.test(state.id)) {
        errors.push(`${path}.id: must be a kebab-case id`);
        return;
      }
      if (seen.has(state.id)) errors.push(`${path}.id: duplicate id "${state.id}"`);
      seen.add(state.id);
      if (typeof state.label !== "string" || state.label.trim().length === 0) {
        errors.push(`${path}.label: must be a non-empty string`);
      }
      const expected = EXPECTED_STATE_RULES.find(([id]) => id === state.id);
      if (!expected) {
        errors.push(`${path}.id: unknown run state "${state.id}"`);
        return;
      }
      const [, kind, terminal, requiresAction, allowedMotion, activityAllowed, stopAllowed] = expected;
      if (state.kind !== kind) errors.push(`${path}.kind: ${state.id} must be ${kind}`);
      if (state.terminal !== terminal) errors.push(`${path}.terminal: ${state.id} must be ${terminal}`);
      if (state.requiresAction !== requiresAction) {
        errors.push(`${path}.requiresAction: ${state.id} must be ${requiresAction}`);
      }
      if (state.allowedMotion !== allowedMotion) {
        errors.push(`${path}.allowedMotion: ${state.id} must be ${allowedMotion}`);
      }
      requireBoolean(state.activityAllowed, `${path}.activityAllowed`, activityAllowed, errors);
      requireBoolean(state.stopAllowed, `${path}.stopAllowed`, stopAllowed, errors);
      requireBoolean(state.requiredText, `${path}.requiredText`, true, errors);
    });
    for (const id of EXPECTED_STATE_IDS) {
      if (!seen.has(id)) errors.push(`runStates: missing state "${id}"`);
    }
  }

  if (requireKeys(contract.decisions, ["noPreselected", "confirmationRequired", "oneReplyKey", "recordRetained"], "decisions", errors)) {
    counts.decisions = Object.keys(contract.decisions).length;
    requireBoolean(contract.decisions.noPreselected, "decisions.noPreselected", true, errors);
    requireBoolean(contract.decisions.confirmationRequired, "decisions.confirmationRequired", true, errors);
    requireBoolean(contract.decisions.recordRetained, "decisions.recordRetained", true, errors);
    const key = contract.decisions.oneReplyKey;
    if (
      !Array.isArray(key) ||
      key.length !== EXPECTED_REPLY_KEY.length ||
      !EXPECTED_REPLY_KEY.every((part) => key.includes(part))
    ) {
      errors.push(`decisions.oneReplyKey: must be ${JSON.stringify(EXPECTED_REPLY_KEY)}`);
    }
  }

  if (requireKeys(contract.progress, ["eventBacked", "allowedSources", "estimatedTimeAllowed", "meteredFactsOnly", "unavailableNotZero"], "progress", errors)) {
    counts.progress = Object.keys(contract.progress).length;
    requireBoolean(contract.progress.eventBacked, "progress.eventBacked", true, errors);
    if (JSON.stringify(contract.progress.allowedSources) !== JSON.stringify(["lifecycle-events"])) {
      errors.push('progress.allowedSources: must be ["lifecycle-events"]');
    }
    requireBoolean(contract.progress.estimatedTimeAllowed, "progress.estimatedTimeAllowed", false, errors);
    requireBoolean(contract.progress.meteredFactsOnly, "progress.meteredFactsOnly", true, errors);
    requireBoolean(contract.progress.unavailableNotZero, "progress.unavailableNotZero", true, errors);
  }

  if (requireKeys(contract.permissions, ["implemented", "requiredFields", "forbiddenUntilImplemented"], "permissions", errors)) {
    requireBoolean(contract.permissions.implemented, "permissions.implemented", false, errors);
    const fields = contract.permissions.requiredFields;
    if (!isStringArray(fields)) {
      errors.push("permissions.requiredFields: must be an array of non-empty strings");
    } else {
      counts.permissionFields = fields.length;
      if (new Set(fields).size !== fields.length) errors.push("permissions.requiredFields: duplicate field");
      for (const field of EXPECTED_PERMISSION_FIELDS) {
        if (!fields.includes(field)) errors.push(`permissions.requiredFields: missing "${field}"`);
      }
      for (const field of fields) {
        if (!EXPECTED_PERMISSION_FIELDS.includes(field)) {
          errors.push(`permissions.requiredFields: unknown field "${field}"`);
        }
      }
    }
    const forbidden = contract.permissions.forbiddenUntilImplemented;
    if (!isStringArray(forbidden)) {
      errors.push("permissions.forbiddenUntilImplemented: must be an array of non-empty strings");
    } else {
      if (new Set(forbidden).size !== forbidden.length) {
        errors.push("permissions.forbiddenUntilImplemented: duplicate entry");
      }
      for (const required of ["permission-gate", "allow-control"]) {
        if (!forbidden.includes(required)) {
          errors.push(`permissions.forbiddenUntilImplemented: missing "${required}"`);
        }
      }
    }
  }

  const motionKeys = ["default", "controlMaxMs", "detailMaxMs", "reducedMotion", "textArrivalMs", "backgroundLoop", "interruptible", "blocksInteraction"];
  if (requireKeys(contract.motion, motionKeys, "motion", errors)) {
    counts.motion = motionKeys.length;
    if (contract.motion.default !== 0) errors.push("motion.default: must be 0");
    requireDuration(contract.motion.controlMaxMs, "motion.controlMaxMs", 150, errors);
    requireDuration(contract.motion.detailMaxMs, "motion.detailMaxMs", 220, errors);
    if (contract.motion.textArrivalMs !== 0) errors.push("motion.textArrivalMs: must be 0");
    requireBoolean(contract.motion.backgroundLoop, "motion.backgroundLoop", false, errors);
    requireBoolean(contract.motion.interruptible, "motion.interruptible", true, errors);
    requireBoolean(contract.motion.blocksInteraction, "motion.blocksInteraction", false, errors);
    const reducedKeys = [
      "mode",
      "durationMs",
      "loopsAllowed",
      "preservesText",
      "preservesActions",
      "livePreferenceChange",
    ];
    if (requireKeys(contract.motion.reducedMotion, reducedKeys, "motion.reducedMotion", errors)) {
      if (contract.motion.reducedMotion.mode !== "immediate") {
        errors.push('motion.reducedMotion.mode: must be "immediate"');
      }
      if (contract.motion.reducedMotion.durationMs !== 0) {
        errors.push("motion.reducedMotion.durationMs: must be 0");
      }
      requireBoolean(contract.motion.reducedMotion.loopsAllowed, "motion.reducedMotion.loopsAllowed", false, errors);
      requireBoolean(contract.motion.reducedMotion.preservesText, "motion.reducedMotion.preservesText", true, errors);
      requireBoolean(contract.motion.reducedMotion.preservesActions, "motion.reducedMotion.preservesActions", true, errors);
      requireBoolean(
        contract.motion.reducedMotion.livePreferenceChange,
        "motion.reducedMotion.livePreferenceChange",
        true,
        errors,
      );
    }
  }

  if (requireKeys(contract.disclosure, ["summaryFirst", "rawReasoningAllowed", "credentialsAllowed"], "disclosure", errors)) {
    requireBoolean(contract.disclosure.summaryFirst, "disclosure.summaryFirst", true, errors);
    requireBoolean(contract.disclosure.rawReasoningAllowed, "disclosure.rawReasoningAllowed", false, errors);
    requireBoolean(contract.disclosure.credentialsAllowed, "disclosure.credentialsAllowed", false, errors);
  }

  if (!Array.isArray(contract.components)) {
    errors.push("components: must be an array");
  } else {
    counts.components = contract.components.length;
    const seen = new Set();
    contract.components.forEach((component, index) => {
      const path = `components[${index}]`;
      if (!requireKeys(component, ["slug", "factoryComponent", "disposition"], path, errors)) return;
      if (typeof component.slug !== "string") {
        errors.push(`${path}.slug: must be a string`);
      } else if (seen.has(component.slug)) {
        errors.push(`${path}.slug: duplicate slug "${component.slug}"`);
      } else {
        seen.add(component.slug);
      }
      const expected = EXPECTED_COMPONENTS.find(([slug]) => slug === component.slug);
      if (!expected) {
        errors.push(`${path}.slug: unknown component slug "${component.slug}"`);
      } else {
        const [, factoryComponent, disposition] = expected;
        if (component.factoryComponent !== factoryComponent) {
          errors.push(`${path}.factoryComponent: ${component.slug} must map to ${factoryComponent}`);
        }
        if (component.disposition !== disposition) {
          errors.push(`${path}.disposition: ${component.slug} must be ${disposition}`);
        }
      }
    });
    for (const [slug] of EXPECTED_COMPONENTS) {
      if (!seen.has(slug)) errors.push(`components: missing component "${slug}"`);
    }
  }

  return { ok: errors.length === 0, errors, counts };
}

export function formatReport(result) {
  const { counts, ok } = result;
  return [
    `${ok ? "PASS" : "FAIL"} ux contract`,
    `${counts.runStates} run states`,
    `${counts.principles} principles`,
    `${counts.components} components`,
    `${counts.permissionFields} permission fields`,
    `${counts.decisions} decision rules`,
    `${counts.progress} progress rules`,
    `${counts.motion} motion rules`,
  ].join(", ");
}

function main() {
  const file = process.argv[2]
    ? resolve(process.argv[2])
    : join(dirname(fileURLToPath(import.meta.url)), "ux-contract.json");
  let contract;
  try {
    contract = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    console.error(`FAIL ${file}: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  const result = validateUxContract(contract);
  console.log(formatReport(result));
  for (const error of result.errors) console.error(`FAIL ${error}`);
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
