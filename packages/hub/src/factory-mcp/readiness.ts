/**
 * The Hub's view of the attempt receipts: the codec re-exported, plus the launch-relative wait both
 * channels use. `mcp-ready.json` alone is server health; admission needs the client's registration
 * proof too, and a closed receipt outranks both. The codec lives in `receipts.ts` so the DSH-side
 * plugin can load it without importing this package.
 */
import { setTimeout as delay } from "node:timers/promises";
import {
  READINESS_WAIT_MS,
  acceptCarrierReady,
  acceptClosedReceipt,
  clientLandingPath,
  monotonicNs,
  readAttemptAnchorNs,
  readClosedReceipt,
  readLandingNs,
  serverLandingPath,
  type ReceiptExpectation,
  type ReceiptRefusal,
  type ReceiptVerdict,
} from "./receipts.ts";

export * from "./receipts.ts";

/** The receipt first observed after this long (launch-relative) is not admission authority. */
export { READINESS_WAIT_MS };

/**
 * Waits for both ready proofs and no closed receipt. A stale attempt directory was reset by the Hub
 * before launch, so only this attempt's own processes can write the accepted files. Cancellation, a
 * dead channel, and the launch-relative deadline are terminal: a matching proof first seen after any
 * of them cannot reopen admission. `timeoutMs: 0` is an explicit single immediate check only when no
 * absolute `deadline` is supplied; an explicitly supplied deadline always bounds the read.
 *
 * A proof first observed at the bound is still admitted when it proves timely arrival: the writer's
 * landing proof (`mcp-landed.json`, `dsh-landed.json`; sampled from `process.hrtime` on the same host
 * only after the atomic link published the receipt) must fall inside the budget. The budget and its
 * anchor are the caller's: `budgetMs` measures the whole factory budget from the attempt's launch
 * anchor in `attempt.json` (the SDK channel, where `initialize` spends the same budget), while its
 * absence measures this wait from its own monotonic start (the headless channel). Neither the wall
 * clock nor a filesystem timestamp takes part, so a stepped clock cannot change the verdict, and a
 * missing, partial or foreign proof fails closed. That admission returns
 * `admittedAfterDeadline: true`, because the caller's own bound check would otherwise discard a proof
 * the landing time just admitted.
 */
export async function awaitCarrierReady(input: {
  readonly readyDir: string;
  readonly expected: ReceiptExpectation;
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  readonly signal?: AbortSignal;
  /** The channel died (child exited or the wire latched): stop waiting on a proof that cannot come. */
  readonly stop?: () => boolean;
  /**
   * The one launch-relative admission bound, in `performance.now()` units. The caller that must
   * recheck at handoff passes the same value, so a second read cannot start a second window.
   */
  readonly deadline?: number;
  /**
   * The whole factory budget the landing proofs are measured against, from the attempt's launch
   * anchor. Omitted, the proofs are measured from this wait's own monotonic start.
   */
  readonly budgetMs?: number;
  /** The proof clock; the controlled-clock seam defaults to the host's `process.hrtime`. */
  readonly nowNs?: () => bigint;
  /** The admission read; the stalled-read seam defaults to the dual-proof gate. */
  readonly readCarrier?: () => ReceiptVerdict;
}): Promise<ReceiptVerdict> {
  const timeoutMs = input.timeoutMs ?? READINESS_WAIT_MS;
  const pollMs = input.pollMs ?? 50;
  const readCarrier =
    input.readCarrier ?? (() => acceptCarrierReady(input.readyDir, input.expected));
  // An explicit absolute bound is authoritative: `timeoutMs` can neither bypass it nor extend it,
  // so only a timeout-only immediate request (no deadline) may skip the bound checks.
  const immediate = input.deadline === undefined && timeoutMs <= 0;
  // `performance.now()` is monotonic: a wall-clock jump cannot extend the admission bound.
  const startedAt = performance.now();
  const deadline = input.deadline ?? startedAt + Math.max(0, timeoutMs);
  // A local wait anchors its proof on the monotonic clock, so the cut-off is derived from a
  // `performance.now()` sample taken beside that anchor — never from a separate earlier one: a pause
  // between two samples would shift the proof window. The sample after the anchor can only shorten
  // the window, and a partly consumed or already crossed bound leaves less of it, so both fail closed.
  const localAnchorNs = input.budgetMs === undefined ? (input.nowNs ?? monotonicNs)() : null;
  const anchoredAt = localAnchorNs === null ? 0 : performance.now();
  // A launch-wide budget is the caller's whole budget from the attempt anchor; a local wait owns only
  // what its own bound leaves at the anchored instant.
  const budgetMs = input.budgetMs ?? Math.max(0, deadline - anchoredAt);
  // Sub-millisecond remainders from the caller's own budget are floored, never rounded up.
  const budgetNs = BigInt(Math.max(0, Math.floor(budgetMs))) * 1_000_000n;
  for (;;) {
    const terminal = terminalRefusal(input);
    if (terminal !== null) return { ok: false, reason: terminal };
    const verdict = readCarrier();
    // Sampled after the read: a read that stalls past the bound must not be judged by an earlier
    // sample, or a receipt linked after the deadline would still look timely.
    const seenAt = performance.now();
    if (verdict.ok) {
      // A cancellation, dead channel or closed marker can land between observing the proofs and
      // returning, and none of them may be outrun by a proof this wait already saw.
      const after = terminalRefusal(input);
      if (after !== null) return { ok: false, reason: after };
      // Observed inside the window: the observation itself proves timely arrival.
      if (immediate || seenAt < deadline) return verdict;
      // First observed at or past the bound: only the post-link landing proofs admit it, and only
      // when every accepted receipt landed inside the budget counted from that budget's anchor.
      const anchorNs = localAnchorNs ?? readAttemptAnchorNs(input.readyDir);
      return landedInBudget(input.readyDir, input.expected, anchorNs, budgetNs)
        ? { ok: true, admittedAfterDeadline: true }
        : { ok: false, reason: "expired" };
    }
    if (immediate) return verdict;
    if (seenAt >= deadline) return { ok: false, reason: "expired" };
    await delay(Math.min(pollMs, deadline - seenAt));
  }
}

/**
 * Every receipt admission accepted must prove its own publication inside the budget: a proof is
 * sampled only after that receipt's atomic link, so a writer paused across the bound lands late and
 * a missing, partial or foreign proof fails closed.
 */
function landedInBudget(
  readyDir: string,
  expected: ReceiptExpectation,
  anchorNs: bigint | null,
  budgetNs: bigint,
): boolean {
  // A zero window proves nothing: a landing exactly at the anchor is not evidence that the proof was
  // published inside a window, so an already-exhausted budget refuses every bound-time proof.
  if (anchorNs === null || budgetNs <= 0n) return false;
  for (const landedPath of [serverLandingPath(readyDir), clientLandingPath(readyDir)]) {
    const landedNs = readLandingNs(landedPath, expected);
    // Strictly after the anchor and strictly before the cutoff: the budget is what is left of the
    // window, so a landing at either edge is not inside it.
    if (landedNs === null || landedNs <= anchorNs || landedNs - anchorNs >= budgetNs) return false;
  }
  return true;
}

/** Whether the launch-relative admission bound has already passed at `now`. */
export function admissionExpired(deadline: number, now = performance.now()): boolean {
  return now >= deadline;
}

function terminalRefusal(input: {
  readonly readyDir: string;
  readonly expected: ReceiptExpectation;
  readonly signal?: AbortSignal;
  readonly stop?: () => boolean;
}): ReceiptRefusal | null {
  if (input.signal?.aborted === true) return "cancelled";
  if (input.stop?.() === true) return "stopped";
  // A closed marker is terminal even before the deadline: no later proof may reopen the attempt.
  if (acceptClosedReceipt(readClosedReceipt(input.readyDir), input.expected).ok) return "closed";
  return null;
}
