/** What the host can do: the NSH host runs and mounts this console. Nothing
 * here claims a runtime service, a Hub or a network path. */
export type HostState = "ready";

/**
 * A runtime slice the native-shell migration still owes. `not-migrated` has no host
 * implementation yet; `external-first` reuses the user's external Node/DSH and only
 * runs fresh HostProof checks — the app never installs, mutates or logs in for them.
 */
export type RuntimeSlice =
  | {
      /** Stable name of the slice, as the console lists it. */
      readonly id: string;
      /** The issue or iteration that owns the remaining work. */
      readonly issue: string;
      readonly state: "not-migrated";
    }
  | {
      readonly id: "node-runtime" | "sign-in";
      readonly issue: "iter-10";
      readonly state: "external-first";
      /** The external-first boundary, so the console never claims app-owned setup. */
      readonly detail: string;
    };

export interface HostReadiness {
  readonly host: HostState;
  readonly slices: readonly RuntimeSlice[];
}

const SLICES: readonly RuntimeSlice[] = [
  {
    id: "node-runtime",
    issue: "iter-10",
    state: "external-first",
    detail:
      "优先复用外部 Node 与 DSH；应用只检查，不安装或改动环境 / Reuses external Node and DSH; check only, never installs or mutates",
  },
  { id: "pet", issue: "I-000296", state: "not-migrated" },
  { id: "in-process-bus", issue: "I-000297", state: "not-migrated" },
  { id: "terminal-adapter", issue: "I-000298", state: "not-migrated" },
  { id: "panic-isolation", issue: "I-000299", state: "not-migrated" },
  { id: "mindcore", issue: "I-000300", state: "not-migrated" },
  {
    id: "sign-in",
    issue: "iter-10",
    state: "external-first",
    detail:
      "由外部 DSH 专用环境完成授权；应用只检查，不读取凭证 / External DSH profile authorizes; check only, never reads credentials",
  },
];

/** The host's readiness report: deterministic, and it names the runtime work
 * that still belongs to its issue instead of pretending the service exists. */
export function hostReadiness(): HostReadiness {
  return { host: "ready", slices: SLICES };
}
