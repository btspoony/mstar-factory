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
  readClosedReceipt,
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
}): Promise<ReceiptVerdict> {
  const timeoutMs = input.timeoutMs ?? READINESS_WAIT_MS;
  const pollMs = input.pollMs ?? 50;
  // An explicit absolute bound is authoritative: `timeoutMs` can neither bypass it nor extend it,
  // so only a timeout-only immediate request (no deadline) may skip the bound checks.
  const immediate = input.deadline === undefined && timeoutMs <= 0;
  // `performance.now()` is monotonic: a wall-clock jump cannot extend the admission bound.
  const deadline = input.deadline ?? performance.now() + Math.max(0, timeoutMs);
  for (;;) {
    const terminal = terminalRefusal(input);
    if (terminal !== null) return { ok: false, reason: terminal };
    if (!immediate && performance.now() >= deadline) return { ok: false, reason: "expired" };
    const verdict = acceptCarrierReady(input.readyDir, input.expected);
    if (verdict.ok) {
      // Resample after the read: a cancellation, dead channel, closed marker, or the deadline can
      // land between observing the files and returning, and none of them may be outrun by a proof
      // this function already saw.
      const after = terminalRefusal(input);
      if (after !== null) return { ok: false, reason: after };
      if (!immediate && performance.now() >= deadline) return { ok: false, reason: "expired" };
      return verdict;
    }
    if (immediate) return verdict;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return verdict;
    await delay(Math.min(pollMs, remaining));
  }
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
