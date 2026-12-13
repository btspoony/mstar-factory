import { expect, test } from "nsh/test";
import {
  acknowledgeDecision,
  applyDecisionReceipt,
  applyMessageReceipt,
  attentionFactories,
  captureDecision,
  captureMessage,
  createForemanState,
  decisionStage,
  displayName,
  isAcknowledged,
  needsAttention,
  readOnlyReason,
  refusalReason,
  resolvedOptionId,
  selectDecisionOption,
  selectedOptionId,
  selectFactory,
  sessionOf,
  updateMessageDraft,
  type ForemanDecision,
  type ForemanFactory,
  type ForemanState,
} from "./foreman-presentation";

const DECISION: ForemanDecision = {
  decisionId: "d1",
  turnId: "t1",
  question: "Ship the history import too?",
  options: [
    { optionId: "core", label: "Core only", recommended: true },
    { optionId: "all", label: "Everything" },
  ],
};

const SECOND: ForemanDecision = {
  decisionId: "d2",
  turnId: "t2",
  question: "Keep the draft?",
  options: [{ optionId: "keep", label: "Keep" }],
};

function factory(overrides: Partial<ForemanFactory> & { factoryId: string; name: string }): ForemanFactory {
  return {
    status: "waiting",
    statusText: "Needs you",
    updatedAt: "14:32",
    prompt: "Plan the release.",
    reply: "Core is verified.",
    activity: [{ at: "14:26", summary: "Core verified" }],
    decision: DECISION,
    ...overrides,
  };
}

const A = factory({ factoryId: "a", name: "Spoke" });
const B = factory({ factoryId: "b", name: "Spoke", status: "working", decision: SECOND });

function base() {
  return createForemanState([A, B], "a");
}

function pendingAnswer() {
  const selected = selectDecisionOption(base(), "a", "core");
  return captureDecision(selected, "a").state;
}

test("equal names stay distinguishable and an unknown target is read-only", () => {
  expect(displayName(A, [A, B])).toBe("Spoke · a");
  expect(displayName(A, [A])).toBe("Spoke");
  expect(readOnlyReason(null)).toBe("unknown");
  expect(readOnlyReason(A)).toBeNull();
  expect(readOnlyReason(factory({ factoryId: "c", name: "C", status: "sleeping" }))).toBe("sleeping");
  expect(readOnlyReason(factory({ factoryId: "c", name: "C", status: "stale" }))).toBe("stale");
  expect(readOnlyReason(factory({ factoryId: "c", name: "C", status: "unavailable" }))).toBe(
    "unavailable",
  );
});

test("message and decision drafts are separate per factory", () => {
  let state = base();
  state = updateMessageDraft(state, "a", "draft for a");
  state = updateMessageDraft(state, "b", "draft for b");
  state = selectDecisionOption(state, "a", "core");
  state = selectDecisionOption(state, "b", "keep");
  expect(sessionOf(state, "a").messageDraft).toBe("draft for a");
  expect(sessionOf(state, "b").messageDraft).toBe("draft for b");
  expect(sessionOf(state, "a").selectedOptionId).toBe("core");
  expect(sessionOf(state, "b").selectedOptionId).toBe("keep");
});

test("no answer is selected or sent without an explicit choice and confirmation", () => {
  const state = base();
  expect(sessionOf(state, "a").selectedOptionId).toBeNull();
  const empty = captureDecision(state, "a");
  expect(empty.failure).toBe("no-selection");
  expect(empty.command).toBeNull();
  expect(empty.state).toBe(state);

  const selected = selectDecisionOption(state, "a", "core");
  expect(decisionStage(selected, "a")).toBe("open");
  const confirmed = captureDecision(selected, "a");
  expect(confirmed.command).toMatchObject({
    kind: "decision",
    factoryId: "a",
    decisionId: "d1",
    turnId: "t1",
    optionId: "core",
  });
  expect(decisionStage(confirmed.state, "a")).toBe("answered");
  expect(needsAttention(confirmed.state, "a")).toBe(false);
  expect(attentionFactories(confirmed.state).map((item) => item.factoryId)).toEqual(["b"]);
});

test("the destination is captured before dispatch and survives switching factories", () => {
  const pending = pendingAnswer();
  const switched = selectFactory(pending, "b");
  const result = applyDecisionReceipt(switched, {
    factoryId: "a",
    decisionId: "d1",
    turnId: "t1",
    attemptId: sessionOf(pending, "a").pending!.attemptId,
    kind: "confirmed",
  });
  expect(result.outcome).toBe("applied");
  expect(decisionStage(result.state, "a")).toBe("resolved");
  expect(sessionOf(result.state, "a").resolvedOptionId).toBe("core");
  expect(sessionOf(result.state, "b").pending).toBeNull();
  expect(result.state.selectedFactoryId).toBe("b");
});

test("stale, duplicate and wrong-factory receipts are ignored", () => {
  const pending = pendingAnswer();
  const attemptId = sessionOf(pending, "a").pending!.attemptId;
  const late = applyDecisionReceipt(pending, {
    factoryId: "a",
    decisionId: "d1",
    turnId: "other-turn",
    attemptId,
    kind: "confirmed",
  });
  expect(late.outcome).toBe("stale");
  expect(decisionStage(late.state, "a")).toBe("answered");

  const wrong = applyDecisionReceipt(pending, {
    factoryId: "b",
    decisionId: "d1",
    turnId: "t1",
    attemptId,
    kind: "confirmed",
  });
  expect(wrong.outcome).toBe("wrong-factory");
  expect(decisionStage(wrong.state, "a")).toBe("answered");
  expect(sessionOf(wrong.state, "b").pending).toBeNull();

  const applied = applyDecisionReceipt(pending, {
    factoryId: "a",
    decisionId: "d1",
    turnId: "t1",
    attemptId,
    kind: "confirmed",
  });
  const duplicate = applyDecisionReceipt(applied.state, {
    factoryId: "a",
    decisionId: "d1",
    turnId: "t1",
    attemptId,
    kind: "confirmed",
  });
  expect(duplicate.outcome).toBe("stale");
  expect(decisionStage(duplicate.state, "a")).toBe("resolved");
});

test("acknowledged, answered and resolved are different states", () => {
  const acknowledged = acknowledgeDecision(base(), "a");
  expect(decisionStage(acknowledged, "a")).toBe("acknowledged");
  expect(isAcknowledged(acknowledged, "a")).toBe(true);
  expect(needsAttention(acknowledged, "a")).toBe(true);
  expect(sessionOf(acknowledged, "a").resolvedOptionId).toBeNull();

  const answered = captureDecision(selectDecisionOption(acknowledged, "a", "core"), "a").state;
  expect(decisionStage(answered, "a")).toBe("answered");
  expect(needsAttention(answered, "a")).toBe(false);

  const resolved = applyDecisionReceipt(answered, {
    factoryId: "a",
    decisionId: "d1",
    turnId: "t1",
    attemptId: sessionOf(answered, "a").pending!.attemptId,
    kind: "confirmed",
  }).state;
  expect(decisionStage(resolved, "a")).toBe("resolved");
  expect(sessionOf(resolved, "a").resolvedOptionId).toBe("core");
});

test("acknowledging a new turn drops the previous turn's selection and refusal", () => {
  const NEXT: ForemanDecision = { ...DECISION, decisionId: "d3", turnId: "t3" };
  const advance = (state: ForemanState): ForemanState => ({
    ...state,
    factories: state.factories.map((item) =>
      item.factoryId === "a" ? { ...item, decision: NEXT } : item,
    ),
  });

  // A prior turn that was selected but not sent must not answer the new one.
  const afterSelected = advance(selectDecisionOption(base(), "a", "core"));
  const acknowledgedAfterSelection = acknowledgeDecision(afterSelected, "a");
  expect(decisionStage(acknowledgedAfterSelection, "a")).toBe("acknowledged");
  expect(selectedOptionId(acknowledgedAfterSelection, "a")).toBeNull();
  expect(refusalReason(acknowledgedAfterSelection, "a")).toBeNull();
  expect(captureDecision(acknowledgedAfterSelection, "a").failure).toBe("no-selection");

  // A prior turn that was resolved must not resurrect its choice either.
  const pending = pendingAnswer();
  const resolved = applyDecisionReceipt(pending, {
    factoryId: "a",
    decisionId: "d1",
    turnId: "t1",
    attemptId: sessionOf(pending, "a").pending!.attemptId,
    kind: "confirmed",
  }).state;
  const acknowledgedAfterResolved = acknowledgeDecision(advance(resolved), "a");
  expect(decisionStage(acknowledgedAfterResolved, "a")).toBe("acknowledged");
  expect(selectedOptionId(acknowledgedAfterResolved, "a")).toBeNull();
  expect(refusalReason(acknowledgedAfterResolved, "a")).toBeNull();
  expect(captureDecision(acknowledgedAfterResolved, "a").failure).toBe("no-selection");

  // A prior turn that was refused must not revive its refusal or choice.
  const refused = applyDecisionReceipt(pending, {
    factoryId: "a",
    decisionId: "d1",
    turnId: "t1",
    attemptId: sessionOf(pending, "a").pending!.attemptId,
    kind: "refused",
    reason: "BUSY",
  }).state;
  const acknowledgedAfterRefusal = acknowledgeDecision(advance(refused), "a");
  expect(decisionStage(acknowledgedAfterRefusal, "a")).toBe("acknowledged");
  expect(selectedOptionId(acknowledgedAfterRefusal, "a")).toBeNull();
  expect(refusalReason(acknowledgedAfterRefusal, "a")).toBeNull();
  expect(captureDecision(acknowledgedAfterRefusal, "a").failure).toBe("no-selection");

  // A same-turn acknowledgment keeps the refusal notice as before.
  expect(decisionStage(acknowledgeDecision(refused, "a"), "a")).toBe("refused");
});

test("a refused answer keeps the explicit choice without an automatic retry", () => {
  const pending = pendingAnswer();
  const refused = applyDecisionReceipt(pending, {
    factoryId: "a",
    decisionId: "d1",
    turnId: "t1",
    attemptId: sessionOf(pending, "a").pending!.attemptId,
    kind: "refused",
    reason: "BUSY",
  });
  expect(refused.outcome).toBe("applied");
  expect(decisionStage(refused.state, "a")).toBe("refused");
  expect(sessionOf(refused.state, "a").selectedOptionId).toBe("core");
  expect(sessionOf(refused.state, "a").pending).toBeNull();
  expect(sessionOf(refused.state, "a").refusalReason).toBe("BUSY");
  expect(needsAttention(refused.state, "a")).toBe(true);

  // Only a new explicit confirmation dispatches again.
  const manual = captureDecision(refused.state, "a");
  expect(manual.command).toMatchObject({ kind: "decision", optionId: "core" });
});

test("a message clears only once captured; a refusal restores the same target's draft", () => {
  let state = updateMessageDraft(base(), "a", "ship the core");
  const empty = captureMessage(base(), "a");
  expect(empty.failure).toBe("empty-message");

  const sent = captureMessage(state, "a");
  expect(sent.command).toMatchObject({ kind: "message", factoryId: "a", text: "ship the core" });
  expect(sessionOf(sent.state, "a").messageDraft).toBe("");
  expect(sessionOf(sent.state, "a").pendingMessage).toMatchObject({
    factoryId: "a",
    text: "ship the core",
  });

  const attemptId = sessionOf(sent.state, "a").pendingMessage!.attemptId;
  const refused = applyMessageReceipt(sent.state, {
    factoryId: "a",
    text: "ship the core",
    attemptId,
    kind: "refused",
    reason: "OFFLINE",
  });
  expect(refused.outcome).toBe("applied");
  expect(sessionOf(refused.state, "a").pendingMessage).toBeNull();
  expect(sessionOf(refused.state, "a").messageDraft).toBe("ship the core");
  expect(sessionOf(refused.state, "a").messageRefusal).toBe("OFFLINE");
  expect(sessionOf(refused.state, "a").sentMessages).toHaveLength(0);

  const delivered = applyMessageReceipt(sent.state, {
    factoryId: "a",
    text: "ship the core",
    attemptId,
    kind: "delivered",
  });
  expect(delivered.outcome).toBe("applied");
  expect(sessionOf(delivered.state, "a").sentMessages).toEqual(["ship the core"]);
  expect(sessionOf(delivered.state, "a").pendingMessage).toBeNull();

  state = updateMessageDraft(delivered.state, "a", "next");
  expect(sessionOf(state, "a").messageRefusal).toBeNull();
});

test("stale message receipts and read-only targets are refused without a draft loss", () => {
  let state = updateMessageDraft(base(), "a", "first");
  state = captureMessage(state, "a").state;
  const stale = applyMessageReceipt(state, {
    factoryId: "a",
    text: "older",
    attemptId: sessionOf(state, "a").pendingMessage!.attemptId,
    kind: "delivered",
  });
  expect(stale.outcome).toBe("stale");
  expect(sessionOf(stale.state, "a").pendingMessage).not.toBeNull();

  const sleeping = createForemanState(
    [factory({ factoryId: "s", name: "Sleeping", status: "sleeping" })],
    "s",
  );
  const sleepingState = updateMessageDraft(sleeping, "s", "hold this");
  const refused = captureMessage(sleepingState, "s");
  expect(refused.failure).toBe("sleeping");
  expect(refused.command).toBeNull();
  expect(refused.state).toBe(sleepingState);
  expect(sessionOf(refused.state, "s").messageDraft).toBe("hold this");

  expect(captureMessage(base(), "missing").failure).toBe("unknown");
  expect(captureDecision(base(), "missing").failure).toBe("unknown");
});

test("a refused message keeps the sent text even after a newer draft", () => {
  let state = updateMessageDraft(base(), "a", "ship the core");
  state = captureMessage(state, "a").state;
  const attemptId = sessionOf(state, "a").pendingMessage!.attemptId;
  state = updateMessageDraft(state, "a", "next message");

  const refused = applyMessageReceipt(state, {
    factoryId: "a",
    text: "ship the core",
    attemptId,
    kind: "refused",
    reason: "OFFLINE",
  });
  expect(refused.outcome).toBe("applied");
  expect(sessionOf(refused.state, "a").messageDraft).toBe("ship the core\nnext message");
  expect(sessionOf(refused.state, "a").messageRefusal).toBe("OFFLINE");
});

test("a manual retry gets a fresh attempt and replays stay stale", () => {
  const pending = pendingAnswer();
  const firstAttempt = sessionOf(pending, "a").pending!.attemptId;
  const refused = applyDecisionReceipt(pending, {
    factoryId: "a",
    decisionId: "d1",
    turnId: "t1",
    attemptId: firstAttempt,
    kind: "refused",
    reason: "BUSY",
  });

  const retried = captureDecision(refused.state, "a");
  const retriedState = retried.state;
  const secondAttempt = sessionOf(retriedState, "a").pending!.attemptId;
  expect(sessionOf(retriedState, "a").refusalReason).toBeNull();
  expect(secondAttempt).not.toBe(firstAttempt);

  const replay = applyDecisionReceipt(retriedState, {
    factoryId: "a",
    decisionId: "d1",
    turnId: "t1",
    attemptId: firstAttempt,
    kind: "refused",
    reason: "BUSY",
  });
  expect(replay.outcome).toBe("stale");
  expect(decisionStage(replay.state, "a")).toBe("answered");
  expect(sessionOf(replay.state, "a").pending).not.toBeNull();
});

test("a replayed message receipt after a retry is stale", () => {
  let state = updateMessageDraft(base(), "a", "first");
  state = captureMessage(state, "a").state;
  const firstAttempt = sessionOf(state, "a").pendingMessage!.attemptId;
  const refused = applyMessageReceipt(state, {
    factoryId: "a",
    text: "first",
    attemptId: firstAttempt,
    kind: "refused",
    reason: "OFFLINE",
  }).state;

  const retried = captureMessage(refused, "a");
  const secondAttempt = sessionOf(retried.state, "a").pendingMessage!.attemptId;
  expect(sessionOf(retried.state, "a").messageRefusal).toBeNull();
  expect(secondAttempt).not.toBe(firstAttempt);

  const replay = applyMessageReceipt(retried.state, {
    factoryId: "a",
    text: "first",
    attemptId: firstAttempt,
    kind: "refused",
    reason: "OFFLINE",
  });
  expect(replay.outcome).toBe("stale");
  expect(sessionOf(replay.state, "a").pendingMessage).not.toBeNull();
});

test("the decision stage belongs to the current decision turn", () => {
  const pending = pendingAnswer();
  const resolved = applyDecisionReceipt(pending, {
    factoryId: "a",
    decisionId: "d1",
    turnId: "t1",
    attemptId: sessionOf(pending, "a").pending!.attemptId,
    kind: "confirmed",
  }).state;
  const NEXT: ForemanDecision = { ...DECISION, decisionId: "d3", turnId: "t3" };
  const nextResolved = {
    ...resolved,
    factories: resolved.factories.map((item) =>
      item.factoryId === "a" ? { ...item, decision: NEXT } : item,
    ),
  };
  expect(decisionStage(nextResolved, "a")).toBe("open");
  expect(resolvedOptionId(nextResolved, "a")).toBeNull();
  expect(needsAttention(nextResolved, "a")).toBe(true);

  const acknowledged = acknowledgeDecision(base(), "a");
  const nextAcknowledged = {
    ...acknowledged,
    factories: acknowledged.factories.map((item) =>
      item.factoryId === "a" ? { ...item, decision: NEXT } : item,
    ),
  };
  expect(decisionStage(nextAcknowledged, "a")).toBe("open");
  expect(isAcknowledged(nextAcknowledged, "a")).toBe(false);

  // The previous turn's selection is not an explicit choice for the new one.
  const selectedOld = selectDecisionOption(base(), "a", "core");
  const movedOn = {
    ...selectedOld,
    factories: selectedOld.factories.map((item) =>
      item.factoryId === "a" ? { ...item, decision: NEXT } : item,
    ),
  };
  expect(selectedOptionId(movedOn, "a")).toBeNull();
  expect(captureDecision(movedOn, "a").failure).toBe("no-selection");
});

test("a turn change voids the old answer state and receipts before the first interaction", () => {
  const NEXT: ForemanDecision = { ...DECISION, decisionId: "d3", turnId: "t3" };
  const advance = (state: ForemanState): ForemanState => ({
    ...state,
    factories: state.factories.map((item) =>
      item.factoryId === "a" ? { ...item, decision: NEXT } : item,
    ),
  });

  // A resolved turn: the first selection starts the next turn open, not resolved.
  const pendingBeforeResolve = pendingAnswer();
  const resolved = applyDecisionReceipt(pendingBeforeResolve, {
    factoryId: "a",
    decisionId: "d1",
    turnId: "t1",
    attemptId: sessionOf(pendingBeforeResolve, "a").pending!.attemptId,
    kind: "confirmed",
  }).state;
  const afterResolved = advance(resolved);
  const selectedNext = selectDecisionOption(afterResolved, "a", "core");
  expect(decisionStage(selectedNext, "a")).toBe("open");
  expect(resolvedOptionId(selectedNext, "a")).toBeNull();
  expect(selectedOptionId(selectedNext, "a")).toBe("core");
  const capturedNext = captureDecision(selectedNext, "a");
  expect(capturedNext.command).toMatchObject({ decisionId: "d3", turnId: "t3", optionId: "core" });
  expect(decisionStage(capturedNext.state, "a")).toBe("answered");

  // The first acknowledgment also starts the next turn clean.
  const acknowledgedNext = acknowledgeDecision(afterResolved, "a");
  expect(decisionStage(acknowledgedNext, "a")).toBe("acknowledged");
  expect(isAcknowledged(acknowledgedNext, "a")).toBe(true);
  expect(resolvedOptionId(acknowledgedNext, "a")).toBeNull();

  // A pending turn the model moved past: its late receipt is stale untouched, and
  // the first selection still belongs to the new turn.
  const pendingOld = pendingAnswer();
  const oldAttempt = sessionOf(pendingOld, "a").pending!.attemptId;
  const afterPending = advance(pendingOld);
  const oldReceipt = {
    factoryId: "a",
    decisionId: "d1",
    turnId: "t1",
    attemptId: oldAttempt,
    kind: "confirmed" as const,
  };
  const late = applyDecisionReceipt(afterPending, oldReceipt);
  expect(late.outcome).toBe("stale");
  expect(late.state).toBe(afterPending);
  expect(decisionStage(late.state, "a")).toBe("open");

  const selectedAfterPending = selectDecisionOption(late.state, "a", "all");
  expect(decisionStage(selectedAfterPending, "a")).toBe("open");
  expect(sessionOf(selectedAfterPending, "a").pending).toBeNull();
  const lateAfterSelection = applyDecisionReceipt(selectedAfterPending, oldReceipt);
  expect(lateAfterSelection.outcome).toBe("stale");
  expect(lateAfterSelection.state).toBe(selectedAfterPending);
  expect(selectedOptionId(lateAfterSelection.state, "a")).toBe("all");

  const captured = captureDecision(selectedAfterPending, "a");
  expect(captured.command).toMatchObject({ decisionId: "d3", turnId: "t3", optionId: "all" });
  const settled = applyDecisionReceipt(captured.state, {
    factoryId: "a",
    decisionId: "d3",
    turnId: "t3",
    attemptId: sessionOf(captured.state, "a").pending!.attemptId,
    kind: "confirmed",
  });
  expect(settled.outcome).toBe("applied");
  expect(decisionStage(settled.state, "a")).toBe("resolved");
  expect(resolvedOptionId(settled.state, "a")).toBe("all");
});
