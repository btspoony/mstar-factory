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
  "RATE_LIMITED",
  "QUOTA_EXCEEDED",
  "MODEL_NOT_FOUND",
  "CONTEXT_OVERFLOW",
] as const;

export type ExternalBrainRefusalCode = (typeof EXTERNAL_BRAIN_REFUSAL_CODES)[number];

/** How a caller can recover from a refusal, as classified by the host adaptation. */
export type ExternalBrainRecoveryClass = "retry" | "caller_action" | "external_action" | "permanent";

/** Concrete sanitized reason an executable failed trust validation. */
export type ExternalBrainTrustFailureReason =
  | "unreadable"
  | "not_regular_file"
  | "not_executable"
  | "world_writable"
  | "foreign_owner"
  | "identity_unobservable"
  | "identity_changed"
  | "shebang_chain_too_deep"
  | "shebang_line_too_long"
  | "shebang_not_utf8"
  | "empty_shebang"
  | "shebang_not_absolute"
  | "dacl_unreadable"
  | "untrusted_dacl"
  | "untrusted_owner"
  | "unsupported_platform";

/** The result union every port operation returns. */
export type ExternalBrainResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: ExternalBrainRefusalCode;
      readonly message: string;
      readonly promptDispatched?: boolean;
      readonly retryable?: boolean;
      readonly recoveryClass?: ExternalBrainRecoveryClass;
      readonly trustReason?: ExternalBrainTrustFailureReason;
    };

/** How a runtime can list its models, as reported by the host adaptation. */
export type ExternalBrainCatalogTier = "catalog" | "default_only" | "session_advertised" | "unavailable";

/** One discovered external brain executable. */
export interface ExternalBrainTarget {
  readonly id: string;
  readonly executable: string;
  readonly catalogTier?: ExternalBrainCatalogTier;
}

/** The model a caller asks the host to select when a session opens. */
export interface ExternalBrainModelPreference {
  readonly provider?: string;
  readonly modelId: string;
  readonly reasoningEffort?: string | null;
}

/** One model a runtime advertises, cataloged or session-scoped. */
export interface ExternalBrainModel {
  readonly modelId: string;
  readonly displayName?: string;
  readonly isDefault: boolean;
  readonly contextWindow?: number;
  readonly capabilities: readonly string[];
  readonly reasoningEfforts: readonly string[];
}

/** One provider and its models in a runtime's model catalog. */
export interface ExternalBrainProvider {
  readonly id: string;
  readonly kind: "real" | "host_managed";
  readonly displayName?: string;
  readonly isDefault: boolean;
  readonly models: readonly ExternalBrainModel[];
}

/** The model catalog a runtime reports without sending a prompt. */
export interface ExternalBrainModelCatalog {
  readonly providers: readonly ExternalBrainProvider[];
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  readonly customizable: boolean;
  readonly source: string;
}

/** Token counts of one usage report; a count the wire did not carry stays `null`. */
export interface ExternalBrainUsage {
  readonly inputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly costUsd: number | null;
  readonly contextWindowUsed: number | null;
  readonly contextWindowSize: number | null;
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
      readonly isError?: boolean;
      readonly exitCode?: number;
      readonly diff?: string;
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
  readonly model?: ExternalBrainModelPreference;
  readonly cwd?: string;
  readonly reasoningBudget?: "low";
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
  /** Models advertised by an open session, for session-scoped catalogs. */
  advertisedModels?(): Promise<ExternalBrainResult<readonly ExternalBrainModel[]>>;
  /** The model an open session currently uses, when the runtime reports one. */
  currentModel?(): Promise<ExternalBrainResult<ExternalBrainModel | null>>;
  /** Delivers a mid-turn steering prompt to the active turn. */
  steer?(prompt: string): Promise<ExternalBrainResult<{ readonly sent: boolean }>>;
  /** Switches the model of an open session in place when supported by the runtime. */
  setModel?(model: ExternalBrainModelPreference): Promise<ExternalBrainResult<void>>;
  /** The native resume token when the driver exposes one; `null` when absent. */
  resumeToken?(): string | null;
}

export interface ExternalBrainPort {
  discover(input?: { readonly loginShell?: boolean }): Promise<ExternalBrainResult<readonly ExternalBrainTarget[]>>;
  probe(target: ExternalBrainTarget): Promise<ExternalBrainResult<void>>;
  openSession(request: ExternalBrainOpenRequest): Promise<ExternalBrainResult<ExternalBrainSession>>;
  /** Reclaims a process group left behind by a previous Hub and proves its final state. */
  reclaim?(pgid: number): Promise<ExternalBrainResult<ExternalBrainReclaimProof>>;
  /** Lists the models a runtime reports without sending a prompt. */
  listModels?(target: ExternalBrainTarget): Promise<ExternalBrainResult<ExternalBrainModelCatalog>>;
  /** Opens a session, runs one turn, and closes the session before returning. */
  runOnce?(
    request: ExternalBrainOpenRequest & { readonly prompt: string; readonly timeoutMs?: number },
    onFrame?: (frame: ExternalBrainFrame) => void,
    signal?: AbortSignal,
  ): Promise<ExternalBrainResult<void>>;
}
