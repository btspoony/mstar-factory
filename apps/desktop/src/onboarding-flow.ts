/**
 * The DSH engine's setup journey over P54 (Node), P55 (DSH) and P56 (account) controllers.
 * It starts once, follows the two real checks in order, and publishes one row per component plus
 * one guide for the first blocker. The generic engine selection flow owns which journey is
 * active; everything DSH-specific stays here. Pure orchestration: no timers, no simulated
 * progress, no browser/terminal openers and no credential reads.
 */
import { createExternalAccountController } from "./account-check-controller";
import type { DshGuidance, DshProfileGap } from "./dsh-check";
import {
  currentSignInEnvironment,
  buildSignInGuide,
  type SignInEnvironment,
} from "./dsh-sign-in";
import type {
  FactoryAction,
  FactoryGuide,
  FactoryGuideAction,
  FactoryGuideStep,
  FactoryJourney,
  FactoryJourneyViewModel,
  FactoryRow,
  FactoryRowState,
} from "./engine-flow";
import type { ExternalGuidance } from "./external-guidance";
import { satisfiesExternalNodeRange } from "./node-check";
import { nodeTickEvidence } from "./node-check-controller";
import type { HostProofReasonCode, HostProofTransport } from "./host-proof";

export type OnboardingSceneId =
  | "start"
  | "check"
  | "stopped"
  | "missing"
  | "mismatch"
  | "login"
  | "account"
  | "expired"
  | "pending"
  | "unavailable"
  | "ok"
  | "finish";

export type OnboardingStage = 0 | 1 | 2;

export type OnboardingAction = FactoryAction;
export type OnboardingGuideStep = FactoryGuideStep;
export type OnboardingGuideAction = FactoryGuideAction;
export type OnboardingGuide = FactoryGuide;
export type OnboardingRowState = FactoryRowState;

/** One always-visible setup row this engine owns: Node, then DSH. */
export interface OnboardingRow extends FactoryRow {
  readonly id: "node" | "dsh";
}

export interface OnboardingViewModel extends FactoryJourneyViewModel {
  readonly scene: OnboardingSceneId;
  readonly rows: readonly OnboardingRow[];
  readonly guide: OnboardingGuide | null;
  readonly primaryAction: OnboardingAction | null;
  readonly secondaryAction: OnboardingAction | null;
}

export type EnvironmentCheckStatus =
  | "idle"
  | "checking"
  | "verified"
  | "missing"
  | "incompatible"
  | "unverified"
  | "stopped";

/** P54's current-cycle Node pass handed to the DSH controller. */
export interface VerifiedNodeProof {
  readonly cycleId: string;
  readonly attemptId: number;
  readonly runtimeId: string;
  readonly observedVersion: string;
}

/** P54's controller snapshot contract (`node-check-controller.ts`). */
export interface NodeControllerSnapshot {
  readonly status: EnvironmentCheckStatus;
  readonly cycleId: string;
  readonly attemptId: number;
  /** The node version this attempt observed; for a pair that is the only standalone proof. */
  readonly observedVersion?: string | null;
  /** What the completed search answered about each executable; absent when it never named it. */
  readonly nodeFound?: boolean;
  readonly dshFound?: boolean;
  readonly verifiedNode?: VerifiedNodeProof;
  readonly code?: HostProofReasonCode | null;
  readonly previouslyVerified: boolean;
  /** Read-only guidance the controller published for its own blocking state. */
  readonly guidance?: ExternalGuidance | null;
}

/** P54's controller contract; structurally satisfied by `createExternalNodeController`. */
export interface NodeCheckController {
  state(): NodeControllerSnapshot;
  check(): Promise<NodeControllerSnapshot>;
  stop(): void;
  reopenSnapshot(): NodeControllerSnapshot;
}

/** P55's verified DSH target (opaque home/workspace identities, never paths). */
export interface VerifiedDshTarget {
  readonly runtimeId: string;
  readonly version: string;
  readonly profileId: string;
  readonly dshHome: string;
  readonly workspaceDir: string;
}

export interface VerifiedDshPass {
  readonly cycleId: string;
  readonly attemptId: number;
  readonly verifiedTarget: VerifiedDshTarget;
}

/** P55's controller snapshot contract (`dsh-check-controller.ts`). */
export interface DshControllerSnapshot {
  readonly status: EnvironmentCheckStatus;
  readonly cycleId: string | null;
  readonly attemptId: number | null;
  readonly verifiedTarget?: VerifiedDshTarget;
  /** `NODE_PREREQUISITE_MISSING` is the DSH stage's own refusal, never a host result. */
  readonly code?: string | null;
  /** Which dedicated-target gap this answer proved; null otherwise. */
  readonly profile: DshProfileGap | null;
  readonly previouslyVerified: boolean;
  /** Read-only guidance the controller published for its own blocking state. */
  readonly guidance?: DshGuidance | null;
}

/** P55's controller contract; structurally satisfied by `createExternalDshController`. */
export interface DshCheckController {
  state(): DshControllerSnapshot;
  check(nodePass: VerifiedNodeProof): Promise<DshControllerSnapshot>;
  stop(): void;
  reopenSnapshot(): DshControllerSnapshot;
}

export type AccountCheckStatus =
  | "idle"
  | "checking"
  | "verified"
  | "unauthenticated"
  | "expired"
  | "profile-mismatch"
  | "incompatible"
  | "unverified"
  | "stopped";

export interface OnboardingCompletionReceipt {
  readonly complete: boolean;
  readonly cycleId: string;
  readonly conversationReady: false;
  readonly dispatchReady: false;
}

/** P56's controller snapshot contract (`account-check-controller.ts`). */
export interface AccountControllerSnapshot {
  readonly status: AccountCheckStatus;
  readonly cycleId: string;
  readonly attemptId: number;
  readonly code?: string | null;
  readonly completion?: OnboardingCompletionReceipt | null;
  readonly previouslyVerified?: boolean;
  readonly summary?: string | null;
}

/** P56's controller contract; structurally satisfied by `createExternalAccountController`. */
export interface AccountCheckController {
  state(): AccountControllerSnapshot;
  check(dshPass: VerifiedDshPass): Promise<AccountControllerSnapshot>;
  stop(): void;
  reopenSnapshot(): AccountControllerSnapshot;
}

/** T8's one-click dedicated-profile creation; a deliberate act, never an automatic repair. */
export type ForemanProfileOutcome = "created" | "exists" | "failed";

export interface OnboardingFlowDeps {
  readonly node: NodeCheckController;
  readonly dsh: DshCheckController;
  readonly account: AccountCheckController;
  /** T8's callback, injected at the app root; absent means no one-click action is offered. */
  readonly createForemanProfile?: () => Promise<ForemanProfileOutcome>;
  /** The host's own data directory facts for the sign-in command; defaults to `process`. */
  readonly signInEnvironment?: () => SignInEnvironment;
}

export interface OnboardingFlow extends FactoryJourney {
  state(): OnboardingViewModel;
  reopenSnapshot(): OnboardingViewModel;
  reset(): OnboardingViewModel;
}

type UiPhase = "idle" | "finished";

type BlockerReason = "missing" | "version" | "profile" | "unverified";

interface Blocker {
  readonly row: "node" | "dsh";
  readonly reason: BlockerReason;
}

export const CREATE_PROFILE_LABEL = "创建 Foreman 配置";
export const PROFILE_CREATE_FAILED = "创建失败，请检查磁盘空间与权限后重试。";

const ATTENTION_SCENES: Readonly<Record<string, true>> = {
  missing: true,
  mismatch: true,
  expired: true,
  pending: true,
  unavailable: true,
};

const TITLE: Record<OnboardingSceneId, string> = {
  start: "准备环境",
  check: "正在检查环境",
  stopped: "检查已停止",
  missing: "安装缺少的组件",
  mismatch: "调整当前环境",
  login: "确认 DeepSeek 账号",
  account: "正在确认账号",
  expired: "需要重新登录",
  pending: "本次检查未通过",
  unavailable: "暂时无法验证",
  ok: "环境已就绪",
  finish: "已完成设置",
};

/** The current DSH pass, or undefined: only a verified snapshot with the cycle's own target counts. */
function dshPassOf(snapshot: DshControllerSnapshot): VerifiedDshPass | undefined {
  const target = snapshot.verifiedTarget;
  if (snapshot.status !== "verified" || target === undefined || snapshot.cycleId === null || snapshot.attemptId === null) {
    return undefined;
  }
  return { cycleId: snapshot.cycleId, attemptId: snapshot.attemptId, verifiedTarget: target };
}

/** The first Node blocker, or null when the row can tick. Node is always handled before DSH. */
function nodeBlocker(snapshot: NodeControllerSnapshot): Blocker | null {
  if (nodeTickEvidence(snapshot)) return null;
  if (snapshot.status === "incompatible") return { row: "node", reason: "version" };
  if (snapshot.status === "unverified") return { row: "node", reason: "unverified" };
  if (snapshot.status !== "missing") return null;
  if (snapshot.nodeFound === false) return { row: "node", reason: "missing" };
  const version = snapshot.observedVersion ?? null;
  if (version !== null && !satisfiesExternalNodeRange(version)) return { row: "node", reason: "version" };
  // A lone node the search named but could not prove, and an older answer that named no tool,
  // are both unconfirmed rather than absent.
  return { row: "node", reason: "unverified" };
}

/** The DSH blocker, only once Node can actually run it. */
function dshBlocker(
  nodeSnap: NodeControllerSnapshot,
  dshSnap: DshControllerSnapshot,
  current: boolean,
): Blocker | null {
  if (!nodeTickEvidence(nodeSnap)) return null;
  if (current) {
    if (dshSnap.status === "missing") return { row: "dsh", reason: "missing" };
    if (dshSnap.status === "incompatible") {
      return { row: "dsh", reason: dshSnap.code === "VERSION_MISMATCH" ? "version" : "profile" };
    }
    if (dshSnap.status === "unverified") return { row: "dsh", reason: "unverified" };
    return null;
  }
  // The environment search itself named a missing DSH beside the node it did find.
  return nodeSnap.dshFound === false ? { row: "dsh", reason: "missing" } : null;
}

function sceneFor(blocker: Blocker, previouslyVerified: boolean): OnboardingSceneId {
  if (blocker.reason === "missing") return "missing";
  if (blocker.reason === "version" || blocker.reason === "profile") return "mismatch";
  return previouslyVerified ? "pending" : "unavailable";
}

function guideOf(guidance: ExternalGuidance | DshGuidance | null | undefined): OnboardingGuide | null {
  return guidance === undefined || guidance === null
    ? null
    : { title: guidance.heading, steps: guidance.steps };
}

function setupRows(
  nodeSnap: NodeControllerSnapshot,
  dshSnap: DshControllerSnapshot,
  current: boolean,
  nodeB: Blocker | null,
  dshB: Blocker | null,
): readonly OnboardingRow[] {
  const nodeTick = nodeTickEvidence(nodeSnap);
  const nodeState: OnboardingRowState =
    nodeSnap.status === "checking"
      ? "checking"
      : nodeSnap.status === "stopped"
        ? "stopped"
        : nodeTick
          ? "verified"
          : nodeSnap.status === "idle"
            ? "waiting"
            : "attention";
  const dshState: OnboardingRowState = !nodeTick
    ? "waiting"
    : dshB !== null
      ? "attention"
      : current && dshSnap.status === "checking"
        ? "checking"
        : current && dshSnap.status === "stopped"
          ? "stopped"
          : current && dshSnap.status === "verified"
            ? "verified"
            : "waiting";

  const nodeStatus =
    nodeState === "checking"
      ? "检查中"
      : nodeState === "stopped"
        ? "已停止"
        : nodeState === "verified"
          ? (nodeSnap.observedVersion ?? "")
          : nodeState === "waiting"
            ? "等待"
            : nodeB?.reason === "missing"
              ? "未找到"
              : nodeB?.reason === "version"
                ? nodeSnap.observedVersion
                  ? `版本不兼容 · ${nodeSnap.observedVersion}`
                  : "版本不兼容"
                : "无法确认";
  const dshProfileStatus =
    dshSnap.profile === "unsafe"
      ? "目录异常"
      : dshSnap.profile === "composition"
        ? "配置不符"
        : "缺少配置";
  const dshStatus =
    dshState === "waiting"
      ? nodeTick
        ? "等待"
        : "等待 Node"
      : dshState === "checking"
        ? "检查中"
        : dshState === "stopped"
          ? "已停止"
          : dshState === "verified"
            ? ""
            : dshB?.reason === "missing"
              ? "未找到"
              : dshB?.reason === "version"
                ? "版本不兼容"
                : dshB?.reason === "profile"
                  ? dshProfileStatus
                  : "无法确认";

  return [
    { id: "node", label: "Node.js", purpose: "运行 DSH", state: nodeState, status: nodeStatus },
    { id: "dsh", label: "DSH", purpose: "连接 Foreman", state: dshState, status: dshStatus },
  ];
}

export interface CycleBoundAccountControllerOptions {
  readonly transport: HostProofTransport;
  readonly deadlineMs?: number;
}

/**
 * P56's account controller owns one verification cycle; a new environment check starts another.
 * The old instance is stopped before it is replaced, so its wait never outlives its cycle.
 */
export function createCycleBoundAccountController(
  options: CycleBoundAccountControllerOptions,
): AccountCheckController {
  let controller: AccountCheckController | null = null;
  const idle: AccountControllerSnapshot = { status: "idle", cycleId: "", attemptId: 0, completion: null };
  return {
    state: () => controller?.state() ?? idle,
    reopenSnapshot: () => controller?.reopenSnapshot() ?? idle,
    check(pass) {
      if (controller === null || controller.state().cycleId !== pass.cycleId) {
        controller?.stop();
        controller = createExternalAccountController({
          transport: options.transport,
          cycleId: pass.cycleId,
          ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
        });
      }
      const current = controller;
      return current.check(pass);
    },
    stop: () => controller?.stop(),
  };
}

/** Builds the DSH journey over the P54–P56 controller contracts. */
export function createOnboardingFlow(deps: OnboardingFlowDeps): OnboardingFlow {
  let uiPhase: UiPhase = "idle";
  let operation = 0;
  let started = false;
  let disposed = false;
  /** The installation step a real focus loss left from; one return consumes it. */
  let away: { readonly row: "node" | "dsh"; readonly cycleId: string } | null = null;
  let profileInFlight = false;
  let profileFailure: string | null = null;
  const listeners = new Set<() => void>();

  const notify = () => {
    if (disposed) return;
    for (const listener of listeners) listener();
  };

  const blockers = () => {
    const nodeSnap = deps.node.state();
    const dshSnap = deps.dsh.state();
    const current = dshSnap.cycleId !== null && dshSnap.cycleId === nodeSnap.cycleId;
    return {
      nodeSnap,
      dshSnap,
      current,
      nodeB: nodeBlocker(nodeSnap),
      dshB: dshBlocker(nodeSnap, dshSnap, current),
    };
  };

  const stopActive = () => {
    if (disposed) return;
    operation += 1;
    uiPhase = "idle";
    away = null;
    if (deps.node.state().status === "checking") deps.node.stop();
    if (deps.dsh.state().status === "checking") deps.dsh.stop();
    if (deps.account.state().status === "checking") deps.account.stop();
    notify();
  };

  const startDsh = (seq: number, nodePass: VerifiedNodeProof): void => {
    const pending = deps.dsh.check(nodePass);
    notify();
    void pending.then(() => {
      if (seq === operation) notify();
    });
  };

  const recheckDsh = (nodePass: VerifiedNodeProof): void => {
    if (disposed) return;
    away = null;
    profileFailure = null;
    const seq = ++operation;
    uiPhase = "idle";
    startDsh(seq, nodePass);
  };

  const runEnvironmentCheck = () => {
    if (disposed) return;
    const seq = ++operation;
    uiPhase = "idle";
    away = null;
    profileFailure = null;
    const nodePending = deps.node.check();
    // The controller enters `checking` synchronously; show that bounded busy state.
    notify();
    void nodePending.then((nodeSnap) => {
      if (seq !== operation) return;
      const nodePass = nodeSnap.status === "verified" ? nodeSnap.verifiedNode : undefined;
      if (nodePass === undefined || nodePass.cycleId !== nodeSnap.cycleId) {
        // A lone compatible Node still ticks its own row; DSH waits for a proven pair.
        notify();
        return;
      }
      // Discovery verifies Node and DSH only; account verification is a separate user action.
      startDsh(seq, nodePass);
    });
  };

  const runAccountCheck = () => {
    if (disposed) return;
    away = null;
    const dshSnap = deps.dsh.state();
    const nodeSnap = deps.node.state();
    const pass = dshPassOf(dshSnap);
    if (
      !pass ||
      nodeSnap.status !== "verified" ||
      nodeSnap.cycleId !== pass.cycleId ||
      nodeSnap.verifiedNode?.runtimeId !== pass.verifiedTarget.runtimeId
    ) {
      // A changed or unverifiable runtime must be re-proven by an environment check.
      runEnvironmentCheck();
      return;
    }
    const seq = ++operation;
    uiPhase = "idle";
    const pending = deps.account.check(pass);
    notify();
    void pending.then(() => {
      if (seq === operation) notify();
    });
  };

  /** Only a settled, current answer that named a missing dedicated target may create it. */
  const profileMissingNow = (): boolean => {
    const nodeSnap = deps.node.state();
    const dshSnap = deps.dsh.state();
    return (
      dshSnap.cycleId !== null &&
      dshSnap.cycleId === nodeSnap.cycleId &&
      dshSnap.status === "incompatible" &&
      dshSnap.profile === "missing"
    );
  };

  const createProfile = () => {
    if (disposed || profileInFlight) return;
    const create = deps.createForemanProfile;
    if (create === undefined) return;
    const nodeSnap = deps.node.state();
    const nodePass = nodeSnap.status === "verified" ? nodeSnap.verifiedNode : undefined;
    if (nodePass === undefined || nodePass.cycleId !== nodeSnap.cycleId) return;
    if (!profileMissingNow()) return;
    const cycleId = nodeSnap.cycleId;
    profileInFlight = true;
    profileFailure = null;
    notify();
    void create()
      .then((outcome) => {
        if (disposed) return;
        profileInFlight = false;
        if (outcome === "failed") {
          profileFailure = PROFILE_CREATE_FAILED;
          notify();
          return;
        }
        // `created` and `exists` are both success; only a still-current gap rechecks, once.
        const stillCurrent = deps.node.state().cycleId === cycleId && profileMissingNow();
        notify();
        if (stillCurrent) recheckDsh(nodePass);
      })
      .catch(() => {
        if (disposed) return;
        profileInFlight = false;
        profileFailure = PROFILE_CREATE_FAILED;
        notify();
      });
  };

  const derive = (): OnboardingViewModel => {
    const nodeSnap = deps.node.state();
    const dshSnap = deps.dsh.state();
    const accountSnap = deps.account.state();
    const nodePass = nodeSnap.status === "verified" ? nodeSnap.verifiedNode : undefined;
    const dshPass = dshPassOf(dshSnap);
    // Only the same cycle's DSH snapshot may describe this environment: an old cycle's
    // stopped/missing/incompatible/unverified state never masks the current node result.
    const dshCurrent = dshSnap.cycleId !== null && dshSnap.cycleId === nodeSnap.cycleId;
    const envChecking = nodeSnap.status === "checking" || (dshSnap.status === "checking" && dshCurrent);
    const envVerified =
      nodePass !== undefined &&
      dshPass !== undefined &&
      nodeSnap.cycleId === dshPass.cycleId &&
      dshSnap.cycleId === nodePass.cycleId &&
      dshPass.verifiedTarget.runtimeId === nodePass.runtimeId;
    // An account snapshot from an earlier cycle cannot block this cycle's login or account stage.
    const accountCurrent = envVerified && accountSnap.cycleId === nodeSnap.cycleId;
    const sameCycleCompletion =
      envVerified &&
      accountSnap.status === "verified" &&
      accountSnap.cycleId === nodePass.cycleId &&
      accountSnap.completion?.complete === true &&
      accountSnap.completion.cycleId === nodePass.cycleId &&
      accountSnap.completion.conversationReady === false;

    const nodeB = nodeBlocker(nodeSnap);
    const dshB = dshBlocker(nodeSnap, dshSnap, dshCurrent);
    const blocker = nodeB ?? dshB;

    let scene: OnboardingSceneId;
    if (envChecking) {
      scene = "check";
    } else if (accountSnap.status === "checking" && accountCurrent) {
      scene = "account";
    } else if (nodeSnap.status === "stopped" || (dshCurrent && dshSnap.status === "stopped")) {
      scene = "stopped";
    } else if (blocker !== null) {
      scene = sceneFor(blocker, blocker.row === "node" ? nodeSnap.previouslyVerified : dshSnap.previouslyVerified);
    } else if (!envVerified) {
      scene = "start";
    } else if (
      (accountSnap.status === "profile-mismatch" || accountSnap.status === "incompatible") &&
      accountCurrent
    ) {
      scene = "mismatch";
    } else if (accountSnap.status === "unverified" && accountCurrent) {
      scene = accountSnap.previouslyVerified ? "pending" : "unavailable";
    } else if (sameCycleCompletion && uiPhase === "finished") {
      scene = "finish";
    } else if (sameCycleCompletion) {
      scene = "ok";
    } else if (accountSnap.status === "expired" && accountCurrent) {
      scene = "expired";
    } else {
      scene = "login";
    }

    const stage: OnboardingStage =
      scene === "login" || scene === "account" || scene === "expired"
        ? 1
        : scene === "ok" || scene === "finish"
          ? 2
          : 0;
    const busy = scene === "check" || scene === "account";
    const recheckEnv: OnboardingAction = { label: "重新检查", run: runEnvironmentCheck };
    const checkAccount: OnboardingAction = {
      label: accountCurrent && accountSnap.status !== "idle" ? "重新检查账号" : "检查账号",
      run: runAccountCheck,
    };
    const primaryAction: OnboardingAction | null = busy
      ? null
      : scene === "start"
        ? null
        : scene === "login"
          ? checkAccount
          : scene === "expired"
            ? { label: "重新检查账号", run: runAccountCheck }
            : scene === "ok"
              ? {
                  label: "完成设置",
                  run: () => {
                    if (disposed) return;
                    away = null;
                    uiPhase = "finished";
                    notify();
                  },
                }
              : scene === "finish"
                ? null
                : recheckEnv;

    // Only the first blocker gets a guide, and it is the controller's own published guidance for
    // that row: no install claim is manufactured here.
    let guide: OnboardingGuide | null = busy
      ? null
      : blocker === null
        ? null
        : blocker.row === "node"
          ? guideOf(nodeSnap.guidance)
          : guideOf(dshCurrent ? dshSnap.guidance : nodeSnap.guidance);
    if (
      guide === null &&
      !busy &&
      accountCurrent &&
      (accountSnap.status === "unauthenticated" || accountSnap.status === "expired")
    ) {
      // Only a settled answer that asked for authorization gets sign-in steps; an already
      // authorized or not-yet-checked account never flashes a re-login.
      guide = buildSignInGuide((deps.signInEnvironment ?? currentSignInEnvironment)());
    }
    if (
      guide !== null &&
      deps.createForemanProfile !== undefined &&
      blocker !== null &&
      blocker.row === "dsh" &&
      blocker.reason === "profile" &&
      dshCurrent &&
      dshSnap.status === "incompatible" &&
      dshSnap.profile === "missing"
    ) {
      guide = {
        ...guide,
        action: {
          label: CREATE_PROFILE_LABEL,
          run: createProfile,
          busy: profileInFlight,
          failure: profileFailure,
        },
      };
    }

    // One visible heading per stage: when a blocker or sign-in guide is active, the stage heading
    // takes its specific title directly instead of repeating a second heading inside the guide.
    const title = guide !== null && scene !== "expired" ? guide.title : TITLE[scene];

    return {
      scene,
      stage,
      litFactory: scene === "ok" || scene === "finish",
      title,
      busy,
      needsAttention: scene in ATTENTION_SCENES,
      rows: setupRows(nodeSnap, dshSnap, dshCurrent, nodeB, dshB),
      guide,
      finished: scene === "finish",
      primaryAction,
      secondaryAction: busy ? { label: "停止检查", run: stopActive } : null,
      conversationReady: false,
      dispatchReady: false,
    };
  };

  return {
    state: derive,
    start() {
      if (disposed || started) return;
      started = true;
      // A console shown again after a check began keeps that check, not a second probe.
      if (deps.node.state().status === "checking") return;
      runEnvironmentCheck();
    },
    setFocused(focused) {
      if (disposed) return;
      if (focused) {
        const edge = away;
        away = null;
        if (edge === null) return;
        const { nodeSnap, dshSnap, current, nodeB, dshB } = blockers();
        if (nodeSnap.status === "checking" || (dshSnap.status === "checking" && current)) return;
        const blocker = nodeB ?? dshB;
        if (blocker === null || blocker.row !== edge.row) return;
        if (blocker.reason !== "missing" && blocker.reason !== "version") return;
        if (nodeSnap.cycleId !== edge.cycleId) return;
        const nodePass = nodeSnap.status === "verified" ? nodeSnap.verifiedNode : undefined;
        if (blocker.row === "dsh" && nodePass !== undefined && nodePass.cycleId === nodeSnap.cycleId) {
          // The same cycle's Node pass still stands; only DSH is checked again.
          recheckDsh(nodePass);
          return;
        }
        runEnvironmentCheck();
        return;
      }

      away = null;
      const { nodeSnap, dshSnap, current, nodeB, dshB } = blockers();
      if (nodeSnap.status === "checking" || (dshSnap.status === "checking" && current)) return;
      const blocker = nodeB ?? dshB;
      if (blocker === null) return;
      // A timeout or an unsafe composition is recovery, not an installation wait.
      if (blocker.reason !== "missing" && blocker.reason !== "version") return;
      away = { row: blocker.row, cycleId: nodeSnap.cycleId };
    },
    reopenSnapshot() {
      deps.node.reopenSnapshot();
      deps.dsh.reopenSnapshot();
      deps.account.reopenSnapshot();
      const vm = derive();
      notify();
      return vm;
    },
    reset() {
      if (disposed) return derive();
      operation += 1;
      uiPhase = "idle";
      away = null;
      const vm = derive();
      notify();
      return vm;
    },
    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      operation += 1;
      away = null;
      if (deps.node.state().status === "checking") deps.node.stop();
      if (deps.dsh.state().status === "checking") deps.dsh.stop();
      if (deps.account.state().status === "checking") deps.account.stop();
      listeners.clear();
    },
  };
}
