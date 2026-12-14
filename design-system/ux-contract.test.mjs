import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  EXPECTED_DESIGNME_COMMIT,
  EXPECTED_STATE_IDS,
  formatReport,
  validateUxContract,
} from "./validate-ux-contract.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(here);
const contractPath = join(here, "ux-contract.json");
const validatorPath = join(here, "validate-ux-contract.mjs");
const contract = JSON.parse(readFileSync(contractPath, "utf8"));
const clone = () => structuredClone(contract);

function expectFailure(mutate, pattern) {
  const candidate = clone();
  mutate(candidate);
  const result = validateUxContract(candidate);
  assert.equal(result.ok, false, "mutated contract must fail");
  assert.ok(
    result.errors.some((error) => pattern.test(error)),
    `expected ${pattern} in:\n${result.errors.join("\n")}`,
  );
}

test("the real contract passes with the pinned source and exact coverage counts", () => {
  const result = validateUxContract(contract);
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.counts, {
    principles: 14,
    runStates: 7,
    components: 6,
    decisions: 4,
    progress: 5,
    permissionFields: 8,
    motion: 8,
  });

  assert.equal(contract.schemaVersion, 1);
  assert.equal(contract.source.research.title, "Motion and UX for an Agent Software Factory");
  assert.match(contract.source.research.url, /^https:\/\//);
  assert.equal(contract.source.designMe.commit, EXPECTED_DESIGNME_COMMIT);
  assert.ok(
    readFileSync(join(repoRoot, "DESIGN.md"), "utf8").includes(EXPECTED_DESIGNME_COMMIT),
    "the contract source pin matches DESIGN.md",
  );

  assert.deepEqual(contract.runStates.map((state) => state.id), EXPECTED_STATE_IDS);
  assert.deepEqual(
    contract.runStates.filter((state) => state.terminal).map((state) => state.id),
    ["complete", "stopped"],
  );
  assert.equal(contract.runStates.find((state) => state.id === "working").allowedMotion, "live-indicator");
  assert.equal(contract.runStates.find((state) => state.id === "blocked").allowedMotion, "none");
  assert.ok(contract.runStates.every((state) => state.requiredText === true));
  assert.ok(contract.runStates.every((state) => state.activityAllowed === (state.kind === "working")));
  assert.ok(contract.runStates.every((state) => state.stopAllowed === (state.kind === "working" || state.kind === "waiting")));

  assert.equal(contract.decisions.noPreselected, true);
  assert.equal(contract.decisions.confirmationRequired, true);
  assert.deepEqual(contract.decisions.oneReplyKey, ["factoryId", "decisionId", "turnId"]);
  assert.equal(contract.decisions.recordRetained, true);

  assert.equal(contract.progress.eventBacked, true);
  assert.deepEqual(contract.progress.allowedSources, ["lifecycle-events"]);
  assert.equal(contract.progress.estimatedTimeAllowed, false);
  assert.equal(contract.progress.meteredFactsOnly, true);
  assert.equal(contract.progress.unavailableNotZero, true);

  assert.equal(contract.permissions.implemented, false);
  assert.ok(contract.permissions.requiredFields.includes("scope"));
  assert.ok(contract.permissions.forbiddenUntilImplemented.includes("permission-gate"));

  assert.equal(contract.motion.default, 0);
  assert.equal(contract.motion.controlMaxMs, 150);
  assert.equal(contract.motion.detailMaxMs, 220);
  assert.equal(contract.motion.textArrivalMs, 0);
  assert.equal(contract.motion.backgroundLoop, false);
  assert.equal(contract.motion.interruptible, true);
  assert.equal(contract.motion.blocksInteraction, false);
  assert.deepEqual(contract.motion.reducedMotion, {
    mode: "immediate",
    durationMs: 0,
    loopsAllowed: false,
    preservesText: true,
    preservesActions: true,
    livePreferenceChange: true,
  });

  assert.equal(contract.disclosure.summaryFirst, true);
  assert.equal(contract.disclosure.rawReasoningAllowed, false);
  assert.equal(contract.disclosure.credentialsAllowed, false);

  const bySlug = Object.fromEntries(contract.components.map((component) => [component.slug, component]));
  assert.equal(bySlug["status-pill"].factoryComponent, "SoftStatusPill");
  assert.equal(bySlug["status-pill"].disposition, "adopted");
  assert.equal(bySlug["step-loader"].disposition, "candidate");
  for (const slug of ["approval-queue", "decision-prompt", "composer", "reasoning-trail"]) {
    assert.equal(bySlug[slug].disposition, "adopted", `${slug} is adopted`);
  }
  for (const component of contract.components) {
    const file = join(repoRoot, "apps/desktop/src/components", `${component.factoryComponent}.tsx`);
    assert.ok(existsSync(file), `${component.factoryComponent}.tsx exists`);
  }

  assert.match(formatReport(result), /7 run states, 14 principles, 6 components/);
});

test("the CLI exits 0 on the real contract and 1 on invalid JSON or a failed contract", () => {
  const valid = spawnSync(process.execPath, [validatorPath], { encoding: "utf8" });
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /PASS ux contract/);
  assert.match(valid.stdout, /7 run states/);
  assert.match(valid.stdout, /14 principles/);
  assert.match(valid.stdout, /6 components/);

  const directory = mkdtempSync(join(tmpdir(), "ux-contract-"));
  try {
    const mutated = clone();
    mutated.decisions.noPreselected = false;
    const invalidPath = join(directory, "invalid.json");
    writeFileSync(invalidPath, JSON.stringify(mutated), "utf8");
    const invalid = spawnSync(process.execPath, [validatorPath, invalidPath], { encoding: "utf8" });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stdout, /FAIL ux contract/);
    assert.match(invalid.stderr, /decisions\.noPreselected: must be true/);

    const malformedPath = join(directory, "malformed.json");
    writeFileSync(malformedPath, "{", "utf8");
    const malformed = spawnSync(process.execPath, [validatorPath, malformedPath], { encoding: "utf8" });
    assert.equal(malformed.status, 1);
    assert.match(malformed.stderr, /FAIL .*malformed\.json/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("source drift, schema drift and unknown fields fail", () => {
  expectFailure((c) => {
    c.source.designMe.commit = "0".repeat(40);
  }, /source\.designMe\.commit: must equal pinned SHA/);
  expectFailure((c) => {
    c.source.designMe.commit = "4af23ba";
  }, /source\.designMe\.commit: must be a 40-character/);
  expectFailure((c) => {
    c.source.research.url = "http://example.com";
  }, /source\.research\.url: must use https/);
  expectFailure((c) => {
    c.source.research.title = "";
  }, /source\.research\.title/);
  expectFailure((c) => {
    c.schemaVersion = 2;
  }, /schemaVersion: must be 1/);
  expectFailure((c) => {
    c.extra = true;
  }, /contract\.extra: unknown field/);
});

test("missing required fields fail with their paths", () => {
  expectFailure((c) => {
    delete c.decisions.noPreselected;
  }, /decisions\.noPreselected: missing/);
  expectFailure((c) => {
    delete c.motion.controlMaxMs;
  }, /motion\.controlMaxMs: missing/);
  expectFailure((c) => {
    delete c.principles[0].text;
  }, /principles\[0\]\.text: missing/);
  expectFailure((c) => {
    delete c.runStates[1].requiredText;
  }, /runStates\[1\]\.requiredText: missing/);
  expectFailure((c) => {
    delete c.components[0].factoryComponent;
  }, /components\[0\]\.factoryComponent: missing/);
  expectFailure((c) => {
    delete c.source.designMe;
  }, /source\.designMe: missing/);
});

test("unknown, missing and duplicate run states fail", () => {
  expectFailure((c) => {
    c.runStates.push({ ...c.runStates[0], id: "celebrating", label: "Celebrating" });
  }, /unknown run state "celebrating"/);
  expectFailure((c) => {
    c.runStates = c.runStates.filter((state) => state.id !== "blocked");
  }, /missing state "blocked"/);
  expectFailure((c) => {
    c.runStates.push(structuredClone(c.runStates[0]));
  }, /duplicate id "queued"/);
  expectFailure((c) => {
    c.runStates[1].allowedMotion = "loop";
  }, /working must be live-indicator/);
  expectFailure((c) => {
    c.runStates.find((state) => state.id === "blocked").allowedMotion = "live-indicator";
  }, /blocked must be none/);
  expectFailure((c) => {
    c.principles[1].id = c.principles[0].id;
  }, /duplicate id/);
  expectFailure((c) => {
    c.runStates.find((state) => state.id === "blocked").activityAllowed = true;
  }, /activityAllowed: must be false/);
  expectFailure((c) => {
    c.runStates.find((state) => state.id === "complete").stopAllowed = true;
  }, /stopAllowed: must be false/);
  expectFailure((c) => {
    c.runStates.find((state) => state.id === "waiting-human").requiresAction = false;
  }, /waiting-human must be true/);
  expectFailure((c) => {
    Object.assign(c.runStates.find((state) => state.id === "blocked"), {
      kind: "working",
      activityAllowed: true,
      stopAllowed: true,
    });
  }, /blocked must be blocked/);
  expectFailure((c) => {
    Object.assign(c.runStates.find((state) => state.id === "waiting-human"), {
      kind: "working",
      activityAllowed: true,
      allowedMotion: "live-indicator",
    });
  }, /waiting-human must be waiting/);
  expectFailure((c) => {
    Object.assign(c.runStates.find((state) => state.id === "complete"), {
      terminal: false,
      requiresAction: true,
    });
  }, /complete must be true/);
  expectFailure((c) => {
    c.runStates.find((state) => state.id === "stopped").allowedMotion = "settle-once";
  }, /stopped must be none/);
});

test("motion beyond the approved limits or an incomplete reduced-motion state fails", () => {
  expectFailure((c) => {
    c.motion.controlMaxMs = 151;
  }, /motion\.controlMaxMs: must be an integer between 0 and 150/);
  expectFailure((c) => {
    c.motion.detailMaxMs = 221;
  }, /motion\.detailMaxMs: must be an integer between 0 and 220/);
  expectFailure((c) => {
    c.motion.default = 1;
  }, /motion\.default: must be 0/);
  expectFailure((c) => {
    c.motion.textArrivalMs = 16;
  }, /motion\.textArrivalMs: must be 0/);
  expectFailure((c) => {
    c.motion.backgroundLoop = true;
  }, /motion\.backgroundLoop: must be false/);
  expectFailure((c) => {
    delete c.motion.reducedMotion.preservesActions;
  }, /motion\.reducedMotion\.preservesActions: missing/);
  expectFailure((c) => {
    c.motion.reducedMotion.livePreferenceChange = false;
  }, /livePreferenceChange: must be true/);
  expectFailure((c) => {
    c.motion.reducedMotion.preservesText = false;
  }, /preservesText: must be true/);
  expectFailure((c) => {
    c.motion.reducedMotion.loopsAllowed = true;
  }, /loopsAllowed: must be false/);
  expectFailure((c) => {
    c.motion.reducedMotion.durationMs = 20;
  }, /reducedMotion\.durationMs: must be 0/);
  expectFailure((c) => {
    c.motion.reducedMotion.mode = "fade";
  }, /reducedMotion\.mode: must be "immediate"/);
  expectFailure((c) => {
    c.motion.interruptible = false;
  }, /motion\.interruptible: must be true/);
  expectFailure((c) => {
    c.motion.blocksInteraction = true;
  }, /motion\.blocksInteraction: must be false/);
});

test("preselected or unscoped approval rules fail", () => {
  expectFailure((c) => {
    c.decisions.noPreselected = false;
  }, /decisions\.noPreselected: must be true/);
  expectFailure((c) => {
    c.decisions.confirmationRequired = false;
  }, /decisions\.confirmationRequired: must be true/);
  expectFailure((c) => {
    c.decisions.oneReplyKey = ["factoryId", "decisionId"];
  }, /decisions\.oneReplyKey/);
  expectFailure((c) => {
    c.decisions.recordRetained = false;
  }, /decisions\.recordRetained: must be true/);
  expectFailure((c) => {
    c.permissions.requiredFields = c.permissions.requiredFields.filter((field) => field !== "scope");
  }, /permissions\.requiredFields: missing "scope"/);
  expectFailure((c) => {
    c.permissions.requiredFields.push("scope");
  }, /permissions\.requiredFields: duplicate field/);
  expectFailure((c) => {
    c.permissions.implemented = true;
  }, /permissions\.implemented: must be false/);
  expectFailure((c) => {
    c.permissions.forbiddenUntilImplemented = ["allow-control"];
  }, /forbiddenUntilImplemented: missing "permission-gate"/);
  expectFailure((c) => {
    c.permissions.forbiddenUntilImplemented.push("allow-control");
  }, /forbiddenUntilImplemented: duplicate entry/);
});

test("estimated progress, fabricated cost and zeroed unavailable values fail", () => {
  expectFailure((c) => {
    c.progress.estimatedTimeAllowed = true;
  }, /progress\.estimatedTimeAllowed: must be false/);
  expectFailure((c) => {
    c.progress.eventBacked = false;
  }, /progress\.eventBacked: must be true/);
  expectFailure((c) => {
    c.progress.allowedSources = ["timer"];
  }, /progress\.allowedSources: must be \["lifecycle-events"\]/);
  expectFailure((c) => {
    c.progress.meteredFactsOnly = false;
  }, /progress\.meteredFactsOnly: must be true/);
  expectFailure((c) => {
    c.progress.unavailableNotZero = false;
  }, /progress\.unavailableNotZero: must be true/);
});

test("raw reasoning, credentials and summary suppression fail disclosure", () => {
  expectFailure((c) => {
    c.disclosure.summaryFirst = false;
  }, /disclosure\.summaryFirst: must be true/);
  expectFailure((c) => {
    c.disclosure.rawReasoningAllowed = true;
  }, /disclosure\.rawReasoningAllowed: must be false/);
  expectFailure((c) => {
    c.disclosure.credentialsAllowed = true;
  }, /disclosure\.credentialsAllowed: must be false/);
});

test("unknown, duplicate or misfiled components fail", () => {
  expectFailure((c) => {
    c.components.push({ slug: "action-cards", factoryComponent: "SoftActivity", disposition: "reference" });
  }, /unknown component slug "action-cards"/);
  expectFailure((c) => {
    c.components.push(structuredClone(c.components[0]));
  }, /duplicate slug "status-pill"/);
  expectFailure((c) => {
    c.components[0].disposition = "copied";
  }, /status-pill must be adopted/);
  expectFailure((c) => {
    c.components = c.components.filter((component) => component.slug !== "composer");
  }, /missing component "composer"/);
  expectFailure((c) => {
    c.components.find((component) => component.slug === "step-loader").disposition = "adopted";
  }, /step-loader must be candidate/);
  expectFailure((c) => {
    c.components[0].factoryComponent = "SoftComposer";
  }, /status-pill must map to SoftStatusPill/);
});
