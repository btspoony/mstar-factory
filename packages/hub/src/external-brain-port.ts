/**
 * The external brain port: the Node-free contract between the Foreman core and whatever process
 * serves a model's turns. The Hub owns the domain; an adapter owns the host, its auth, and the
 * process group, and reports reclaim proof when a session closes.
 */

/** Every refusal the port can report; string literals keep the contract serializable. */
export const EXTERNAL_BRAIN_REFUSAL_CODES = [
  "HOST_AUTH_UNAVAILABLE",
  "UNSUPPORTED",
  "TIMEOUT",
  "CANCELLED",
  "NOT_INSTALLED",
  "PROBE_FAILED",
  "PROVIDER_FAILED",
  "INVALID_REQUEST",
] as const;

export type ExternalBrainRefusalCode = (typeof EXTERNAL_BRAIN_REFUSAL_CODES)[number];

/** The result union every port operation returns. */
export type ExternalBrainResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: ExternalBrainRefusalCode; readonly message: string };

/** One discovered external brain executable. */
export interface ExternalBrainTarget {
  readonly id: string;
  readonly executable: string;
}

/** Token counts of one usage report; a count the wire did not carry stays `null`. */
export interface ExternalBrainUsage {
  readonly inputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly outputTokens: number | null;
}

interface ExternalBrainFrameBase {
  /** Present when the wire reported usage counts with this frame. */
  readonly usage?: ExternalBrainUsage;
}

/** One streamed frame of a turn: assistant text, reasoning, a tool call or update, or a status line. */
export type ExternalBrainFrame =
  | (ExternalBrainFrameBase & { readonly kind: "text"; readonly text: string })
  | (ExternalBrainFrameBase & { readonly kind: "thought"; readonly text: string })
  | (ExternalBrainFrameBase & {
      readonly kind: "tool_call";
      readonly callId: string;
      readonly name: string;
      readonly input?: unknown;
    })
  | (ExternalBrainFrameBase & {
      readonly kind: "tool_call_update";
      readonly callId: string;
      readonly status: "pending" | "running" | "completed" | "failed";
      readonly output?: unknown;
    })
  | (ExternalBrainFrameBase & { readonly kind: "status"; readonly status: string; readonly detail?: string });

/** What a closed session proved about the process group it launched. */
export interface ExternalBrainReclaimProof {
  /** `null` when no process was started. */
  readonly pgid: number | null;
  /** What reclaim proved; `null` when no process was started. */
  readonly treeState: "gone" | "alive" | "unverified" | null;
}

export interface ExternalBrainOpenRequest {
  readonly target: ExternalBrainTarget;
  readonly model?: string;
}

export interface ExternalBrainSession {
  /** The launched process group's id, when the adapter can report it; restart recovery reclaims by it. */
  readonly pgid?: number | null;
  turn(
    prompt: string,
    onFrame: (frame: ExternalBrainFrame) => void,
    signal?: AbortSignal,
  ): Promise<ExternalBrainResult<void>>;
  /** Stops the in-flight turn; `close` still proves the process group's final state. */
  cancel(): void;
  /** Closes the session and returns the process group's reclaim proof. */
  close(): Promise<ExternalBrainReclaimProof>;
}

export interface ExternalBrainPort {
  discover(input?: { readonly loginShell?: boolean }): Promise<ExternalBrainResult<readonly ExternalBrainTarget[]>>;
  probe(target: ExternalBrainTarget): Promise<ExternalBrainResult<void>>;
  openSession(request: ExternalBrainOpenRequest): Promise<ExternalBrainResult<ExternalBrainSession>>;
  /** Reclaims a process group left behind by a previous Hub and proves its final state. */
  reclaim?(pgid: number): Promise<ExternalBrainResult<ExternalBrainReclaimProof>>;
}
