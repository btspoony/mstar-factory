/** What the host can do: the NSH host runs and mounts this console. Nothing
 * here claims a runtime service, a Hub or a network path. */
export type HostState = "ready";

/**
 * A runtime slice the native-shell migration still owes. `not-migrated` has no host
 * implementation yet; `host-pending` has its CLI runtime ready and only its in-app
 * installation/onboarding entry missing.
 */
export type RuntimeSlice =
  | {
      /** Stable name of the slice, as the console lists it. */
      readonly id: string;
      /** The issue that owns the remaining work. */
      readonly issue: string;
      readonly state: "not-migrated";
    }
  | {
      readonly id: string;
      readonly issue: string;
      readonly state: "host-pending";
      /** What already shipped, so the console never reads as if nothing exists. */
      readonly detail: string;
    };

export interface HostReadiness {
  readonly host: HostState;
  readonly slices: readonly RuntimeSlice[];
}

const SLICES: readonly RuntimeSlice[] = [
  // I-000301 owns the NSH in-app owned Node runtime onboarding (and sign-in); the CLI runtime it
  // installs is the one I-000294 delivered.
  {
    id: "node-runtime",
    issue: "I-000301",
    state: "host-pending",
    detail:
      "CLI 运行期已就绪;应用内安装/引导待接入 / CLI runtime ready; in-app install/onboarding pending",
  },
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
  return { host: "ready", slices: SLICES };
}
