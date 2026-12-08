/** What the host can do: the NSH host runs and mounts this console. Nothing
 * here claims a runtime service, a Hub or a network path. */
export type HostState = "ready";

/** A runtime slice the native-shell migration has not carried over yet. */
export interface RuntimeSlice {
  /** Stable name of the slice, as the console lists it. */
  readonly id: string;
  /** The issue that owns the slice's migration. */
  readonly issue: string;
  readonly state: "not-migrated";
}

export interface HostReadiness {
  readonly host: HostState;
  readonly slices: readonly RuntimeSlice[];
}

const NOT_MIGRATED: readonly RuntimeSlice[] = [
  { id: "node-runtime", issue: "I-000294", state: "not-migrated" },
  { id: "updater", issue: "I-000295", state: "not-migrated" },
  { id: "pet", issue: "I-000296", state: "not-migrated" },
  { id: "in-process-bus", issue: "I-000297", state: "not-migrated" },
  { id: "terminal-adapter", issue: "I-000298", state: "not-migrated" },
  { id: "panic-isolation", issue: "I-000299", state: "not-migrated" },
  { id: "mindcore", issue: "I-000300", state: "not-migrated" },
  { id: "sign-in", issue: "I-000301", state: "not-migrated" },
];

/** The host's readiness report: deterministic, and it names the runtime work
 * that still belongs to its issue instead of pretending the service exists. */
export function hostReadiness(): HostReadiness {
  return { host: "ready", slices: NOT_MIGRATED };
}
