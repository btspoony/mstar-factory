/**
 * The 13-scene external-first onboarding view model over P54 (Node), P55 (DSH)
 * and P56 (account) controllers. Pure orchestration: no timers, no simulated
 * progress, no browser/terminal openers and no credential reads.
 */
import {
  redactHostText,
  type HostProofEnvelope,
  type HostProofReasonCode,
  type HostProofRunner,
  type HostProofSettlement,
} from "./host-proof";

export type OnboardingSceneId =
  | "start"
  | "check"
  | "stopped"
  | "missing"
  | "guide"
  | "mismatch"
  | "login"
  | "account"
  | "expired"
  | "pending"
  | "unavailable"
  | "ok"
  | "finish";

export type OnboardingStage = 0 | 1 | 2;

export interface OnboardingAction {
  readonly label: string;
  readonly run: () => void;
}

export interface OnboardingDisclosure {
  readonly summary: string;
  readonly defaultOpen: boolean;
  readonly items: readonly { readonly term: string; readonly detail: string }[];
}

export interface OnboardingViewModel {
  readonly scene: OnboardingSceneId;
  readonly stage: OnboardingStage;
  /** Lit only when environment and account both hold fresh same-cycle proof. */
  readonly litFactory: boolean;
  readonly title: string;
  readonly hint: string;
  readonly busy: boolean;
  readonly needsAttention: boolean;
  readonly primaryAction: OnboardingAction | null;
  /** Only a running check offers 停止检查, alongside no primary action. */
  readonly secondaryAction: OnboardingAction | null;
  readonly disclosure: OnboardingDisclosure;
  readonly conversationReady: false;
  readonly dispatchReady: false;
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
  readonly observedVersion?: string | null;
  readonly verifiedNode?: VerifiedNodeProof;
  readonly code?: HostProofReasonCode | null;
  readonly previouslyVerified: boolean;
  readonly summary?: string | null;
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
  readonly cycleId: string;
  readonly attemptId: number;
  readonly verifiedTarget?: VerifiedDshTarget;
  readonly verifiedDsh?: VerifiedDshPass;
  readonly code?: HostProofReasonCode | null;
  readonly previouslyVerified: boolean;
  readonly summary?: string | null;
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

export interface ReleaseReference {
  readonly node: string;
  readonly dsh: string;
}

export interface OnboardingFlowDeps {
  readonly node: NodeCheckController;
  readonly dsh: DshCheckController;
  readonly account: AccountCheckController;
  /** Read from the app's native release lock at render time, never a second lock. */
  readonly reference: () => ReleaseReference;
}

export interface OnboardingFlow {
  state(): OnboardingViewModel;
  /** Re-syncs from the controllers after the console window is shown again. */
  reopenSnapshot(): OnboardingViewModel;
  /** Drops transient guidance/completion navigation and any in-flight reply. */
  reset(): OnboardingViewModel;
  subscribe(listener: () => void): () => void;
}

type UiPhase = "idle" | "guide" | "finished";

const ATTENTION_SCENES: Readonly<Record<string, true>> = {
  missing: true,
  guide: true,
  mismatch: true,
  expired: true,
  pending: true,
  unavailable: true,
};

const TITLE: Record<OnboardingSceneId, string> = {
  start: "连接你的 Foreman",
  check: "正在检查环境",
  stopped: "检查已停止",
  missing: "需要配置运行环境",
  guide: "在终端中准备环境",
  mismatch: "当前环境不匹配",
  login: "确认 DeepSeek 账号",
  account: "正在确认账号",
  expired: "需要重新登录",
  pending: "当前环境未验证",
  unavailable: "暂时无法验证",
  ok: "本次检查通过",
  finish: "已完成设置",
};

function environmentDisclosure(reference: ReleaseReference, open: boolean): OnboardingDisclosure {
  const version = safeVersion(reference.node);
  const dsh = safeVersion(reference.dsh);
  return {
    summary: "终端检查步骤",
    defaultOpen: open,
    items: [
      { term: "1 · 查看已有工具", detail: "可在终端手动运行 command -v node; command -v dsh。命令仅供查看，应用不会执行。" },
      {
        term: "2 · 对照当前版本",
        detail: `参考环境：Node ${version}、DSH ${dsh}。缺少兼容版本时请为 Foreman 单独配置，保留日常使用的版本，不必覆盖全局安装。`,
      },
      {
        term: "3 · 返回复检",
        detail:
          "检查会自动加载默认 shell 的启动文件并读取 PATH；旧标签页里临时切换的版本，新开终端可能不生效。终端找到命令不代表应用已验证，完成后请回到这里重新检查。",
      },
    ],
  };
}

function safeVersion(value: string): string {
  return /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(value) ? value : "未知";
}

function hintFor(scene: OnboardingSceneId, summary?: string | null): string {
  const detail = summary ? redactHostText(summary) : "";
  switch (scene) {
    case "start":
      return "优先使用已有的 Node 和 DSH。晨星工厂只检查环境，不会安装软件或改动你的配置。";
    case "check":
      return "正在自动读取默认终端的启动配置，确认 Node、DSH 和 Foreman 专用工作区是否匹配。不会打开终端窗口。";
    case "stopped":
      return "没有更改你的环境或外部登录。你可以随时重新检查。";
    case "missing":
      return "没有找到可用的环境。请在终端完成配置，再回来检查。";
    case "guide":
      return "打开终端，按下方指引检查 Node 和 DSH。完成后回到这里，重新检查。";
    case "mismatch":
      return "已找到的运行环境版本、组合或专用配置与 Foreman 不兼容。请在外部单独配置兼容环境，保留日常使用的版本。";
    case "login":
      return detail
        ? `环境检查通过。${detail}`
        : "环境检查通过。请在 Foreman 专用的 DSH 环境中确认登录，再回来检查账号。应用不会打开浏览器或读取凭证。";
    case "account":
      return "正在等待 Foreman 返回本次账号检查结果。不读取你的凭证。";
    case "expired":
      return "请在 Foreman 的 DSH 环境中重新登录，再回到这里检查。";
    case "pending":
      return "上次检查通过，但本次没有收到有效响应（可能是启动脚本提示、超时或运行时发生变化）。请确认外部环境可用后重新检查环境。";
    case "unavailable":
      return detail
        ? `暂时无法取得有效响应。${detail}`
        : "终端里的检查结果不能证明应用能连接 Foreman。请检查外部配置，稍后再试。";
    case "ok":
      return "Foreman 的环境和账号已确认。对话和工单尚未开放。";
    case "finish":
      return "你可以关闭窗口。下次打开应用时，我们会重新确认环境。对话和工单尚未开放。";
  }
}

function disclosureFor(
  scene: OnboardingSceneId,
  stage: OnboardingStage,
  reference: ReleaseReference,
): OnboardingDisclosure {
  if (scene === "guide") return environmentDisclosure(reference, true);
  if (scene === "missing" || scene === "mismatch" || scene === "unavailable" || scene === "pending") {
    return environmentDisclosure(reference, false);
  }
  if (stage === 1 || stage === 2) {
    return {
      summary: stage === 1 ? "为什么要在 DSH 中登录？" : "检查范围说明",
      defaultOpen: false,
      items: [
        {
          term: "凭证只交给 DSH",
          detail: "请在 Foreman 专用的 DSH 环境中完成外部登录。个人 DSH 的登录状态不能代替本次确认，应用不读取凭证文件。",
        },
        {
          term: "停止与关闭的边界",
          detail: "停止检查或关闭窗口只结束应用的本次检查，不会取消、接管或清理你在外部终端中的登录操作。",
        },
      ],
    };
  }
  return {
    summary: "会检查什么？",
    defaultOpen: false,
    items: [
      {
        term: "运行环境",
        detail: "自动检查默认 shell 启动配置中的 Node、DSH 和 Foreman 专用配置，不打开终端窗口，也不安装或修改软件。",
      },
      {
        term: "当前参考版本",
        detail: `Node ${safeVersion(reference.node)}、DSH ${safeVersion(reference.dsh)}。只有缺少或不兼容时才需要手动配置。`,
      },
    ],
  };
}

/** Builds the onboarding flow over the P54–P56 controller contracts. */
export function createOnboardingFlow(deps: OnboardingFlowDeps): OnboardingFlow {
  let uiPhase: UiPhase = "idle";
  let operation = 0;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const stopActive = () => {
    operation += 1;
    uiPhase = "idle";
    if (deps.node.state().status === "checking") deps.node.stop();
    if (deps.dsh.state().status === "checking") deps.dsh.stop();
    if (deps.account.state().status === "checking") deps.account.stop();
    notify();
  };

  const runEnvironmentCheck = () => {
    const seq = ++operation;
    uiPhase = "idle";
    notify();
    const nodePending = deps.node.check();
    // The controller enters `checking` synchronously; show that bounded busy state.
    notify();
    void nodePending.then((nodeSnap) => {
      if (seq !== operation) return;
      notify();
      const nodePass = nodeSnap.status === "verified" ? nodeSnap.verifiedNode : undefined;
      if (!nodePass || nodePass.cycleId !== nodeSnap.cycleId) return;
      // Discovery verifies Node and DSH only; account verification is a separate user action.
      const dshPending = deps.dsh.check(nodePass);
      notify();
      void dshPending.then(() => {
        if (seq === operation) notify();
      });
    });
  };

  const runAccountCheck = () => {
    const dshSnap = deps.dsh.state();
    const nodeSnap = deps.node.state();
    const pass =
      dshSnap.verifiedDsh ??
      (dshSnap.status === "verified" && dshSnap.verifiedTarget
        ? { cycleId: dshSnap.cycleId, attemptId: dshSnap.attemptId, verifiedTarget: dshSnap.verifiedTarget }
        : undefined);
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
    notify();
    const pending = deps.account.check(pass);
    notify();
    void pending.then(() => {
      if (seq === operation) notify();
    });
  };

  const showGuide = () => {
    operation += 1;
    uiPhase = "guide";
    notify();
  };

  const derive = (): OnboardingViewModel => {
    const reference = deps.reference();
    const nodeSnap = deps.node.state();
    const dshSnap = deps.dsh.state();
    const accountSnap = deps.account.state();
    const envChecking = nodeSnap.status === "checking" || dshSnap.status === "checking";
    const nodePass = nodeSnap.status === "verified" ? nodeSnap.verifiedNode : undefined;
    const dshPass = dshSnap.status === "verified" ? dshSnap.verifiedDsh : undefined;
    const envVerified =
      nodePass !== undefined &&
      dshPass !== undefined &&
      nodeSnap.cycleId === dshPass.cycleId &&
      dshSnap.cycleId === nodePass.cycleId &&
      dshPass.verifiedTarget.runtimeId === nodePass.runtimeId;
    const sameCycleCompletion =
      envVerified &&
      accountSnap.status === "verified" &&
      accountSnap.cycleId === nodePass.cycleId &&
      accountSnap.completion?.complete === true &&
      accountSnap.completion.cycleId === nodePass.cycleId &&
      accountSnap.completion.conversationReady === false;

    let scene: OnboardingSceneId;
    let summary: string | null = null;
    if (envChecking) {
      scene = "check";
    } else if (accountSnap.status === "checking" && envVerified) {
      scene = "account";
    } else if (nodeSnap.status === "stopped" || dshSnap.status === "stopped") {
      scene = "stopped";
    } else if (uiPhase === "guide") {
      scene = "guide";
      summary =
        (nodeSnap.status !== "idle" && nodeSnap.status !== "verified"
          ? nodeSnap.summary
          : dshSnap.status !== "idle" && dshSnap.status !== "verified"
            ? dshSnap.summary
            : accountSnap.summary) ?? null;
    } else if (nodeSnap.status === "missing" || dshSnap.status === "missing") {
      scene = "missing";
      summary = (nodeSnap.status === "missing" ? nodeSnap.summary : dshSnap.summary) ?? null;
    } else if (nodeSnap.status === "incompatible" || dshSnap.status === "incompatible") {
      scene = "mismatch";
      summary = (nodeSnap.status === "incompatible" ? nodeSnap.summary : dshSnap.summary) ?? null;
    } else if (nodeSnap.status === "unverified" || dshSnap.status === "unverified") {
      const previously = nodeSnap.previouslyVerified || dshSnap.previouslyVerified;
      scene = previously ? "pending" : "unavailable";
      summary = (nodeSnap.status === "unverified" ? nodeSnap.summary : dshSnap.summary) ?? null;
    } else if (!envVerified) {
      scene = "start";
    } else if (accountSnap.status === "profile-mismatch") {
      scene = "mismatch";
      summary = accountSnap.summary ?? null;
    } else if (accountSnap.status === "unverified") {
      scene = accountSnap.previouslyVerified ? "pending" : "unavailable";
      summary = accountSnap.summary ?? null;
    } else if (sameCycleCompletion && uiPhase === "finished") {
      scene = "finish";
    } else if (sameCycleCompletion) {
      scene = "ok";
    } else if (accountSnap.status === "expired") {
      scene = "expired";
    } else {
      if (accountSnap.status === "stopped") {
        summary = "账号检查已停止，没有读取或更改你的外部登录。";
      } else if (accountSnap.status === "unauthenticated") {
        summary = "Foreman 专用 DSH 环境尚未确认账号授权。请在外部完成登录后再检查。";
      }
      scene = "login";
    }

    const stage: OnboardingStage = scene === "login" || scene === "account" || scene === "expired" ? 1 : scene === "ok" || scene === "finish" ? 2 : 0;
    const busy = scene === "check" || scene === "account";
    const litFactory = scene === "ok" || scene === "finish";
    const recheckEnv: OnboardingAction = { label: "重新检查", run: runEnvironmentCheck };
    const primaryAction: OnboardingAction | null = busy
      ? null
      : scene === "start"
        ? { label: "检查已有环境", run: runEnvironmentCheck }
        : scene === "stopped" || scene === "guide" || scene === "pending"
          ? recheckEnv
          : scene === "missing" || scene === "mismatch" || scene === "unavailable"
            ? { label: "查看终端指引", run: showGuide }
            : scene === "login"
              ? { label: accountSnap.status === "idle" ? "检查账号" : "重新检查账号", run: runAccountCheck }
              : scene === "expired"
                ? { label: "重新检查账号", run: runAccountCheck }
                : scene === "ok"
                  ? {
                      label: "完成设置",
                      run: () => {
                        uiPhase = "finished";
                        notify();
                      },
                    }
                  : recheckEnv;

    return {
      scene,
      stage,
      litFactory,
      title: TITLE[scene],
      hint: scene === "guide" ? hintFor(scene) : hintFor(scene, summary),
      busy,
      needsAttention: scene in ATTENTION_SCENES,
      primaryAction,
      secondaryAction: busy ? { label: "停止检查", run: stopActive } : null,
      disclosure: disclosureFor(scene, stage, reference),
      conversationReady: false,
      dispatchReady: false,
    };
  };

  return {
    state: derive,
    reopenSnapshot() {
      deps.node.reopenSnapshot();
      deps.dsh.reopenSnapshot();
      deps.account.reopenSnapshot();
      const vm = derive();
      notify();
      return vm;
    },
    reset() {
      operation += 1;
      uiPhase = "idle";
      const vm = derive();
      notify();
      return vm;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * Bridges P53's reviewed `HostProofRunner` to the P54–P56 controller contracts
 * so the native console runs today; P54–P56 replace these three instances at
 * integration without changing `createOnboardingFlow`.
 */
export function createP53OnboardingControllers(
  createRunner: (cycleId: string) => HostProofRunner<unknown>,
): { node: NodeCheckController; dsh: DshCheckController; account: AccountCheckController } {
  let cycleSeq = 0;
  let cycleId = "c0";
  let runner: HostProofRunner<unknown> | null = null;
  let nodeSnap: NodeControllerSnapshot = { status: "idle", cycleId, attemptId: 0, previouslyVerified: false };
  let dshSnap: DshControllerSnapshot = { status: "idle", cycleId, attemptId: 0, previouslyVerified: false };
  let accountSnap: AccountControllerSnapshot = { status: "idle", cycleId, attemptId: 0, completion: null };

  const envelopeOf = <T>(settlement: HostProofSettlement<T>): HostProofEnvelope<T> | null =>
    settlement.published ? settlement.envelope : null;

  return {
    node: {
      state: () => nodeSnap,
      reopenSnapshot: () => nodeSnap,
      async check() {
        cycleSeq += 1;
        cycleId = `c${Date.now().toString(36)}${cycleSeq}`;
        const current = createRunner(cycleId);
        runner = current;
        const previouslyVerified = nodeSnap.status === "verified" || nodeSnap.previouslyVerified;
        nodeSnap = { status: "checking", cycleId, attemptId: 0, previouslyVerified };
        // A new environment cycle invalidates all downstream DSH and account passes.
        dshSnap = { status: "idle", cycleId, attemptId: 0, previouslyVerified: false };
        accountSnap = { status: "idle", cycleId, attemptId: 0, completion: null };
        const envelope = envelopeOf(await current.run({ check: "node" }));
        if (envelope === null || runner !== current) return nodeSnap;
        if (envelope.outcome === "verified") {
          const payload = envelope.payload as { runtimeId?: unknown } | undefined;
          if (typeof payload?.runtimeId !== "string" || !/^[0-9a-f]{32}$/.test(payload.runtimeId)) {
            nodeSnap = {
              status: "unverified",
              cycleId,
              attemptId: envelope.attemptId,
              code: "MALFORMED_RESPONSE",
              previouslyVerified,
            };
            return nodeSnap;
          }
          const verifiedNode: VerifiedNodeProof = {
            cycleId,
            attemptId: envelope.attemptId,
            runtimeId: payload.runtimeId,
            observedVersion: "",
          };
          nodeSnap = {
            status: "verified",
            cycleId,
            attemptId: envelope.attemptId,
            verifiedNode,
            previouslyVerified: true,
            summary: envelope.summary,
          };
        } else {
          nodeSnap = {
            status: envelope.outcome,
            cycleId,
            attemptId: envelope.attemptId,
            code: envelope.code,
            previouslyVerified,
            summary: envelope.summary,
          };
        }
        return nodeSnap;
      },
      stop() {
        if (runner && nodeSnap.status === "checking") {
          const envelope = runner.stop();
          if (envelope) {
            nodeSnap = {
              status: "stopped",
              cycleId,
              attemptId: envelope.attemptId,
              code: envelope.code,
              previouslyVerified: nodeSnap.previouslyVerified,
            };
          }
        }
      },
    },
    dsh: {
      state: () => dshSnap,
      reopenSnapshot: () => dshSnap,
      async check(nodePass) {
        const current = runner;
        if (!current || nodeSnap.status !== "verified" || nodePass.cycleId !== cycleId || nodePass.runtimeId !== nodeSnap.verifiedNode?.runtimeId) {
          dshSnap = { status: "unverified", cycleId, attemptId: 0, code: "STALE_ATTEMPT", previouslyVerified: dshSnap.previouslyVerified };
          return dshSnap;
        }
        const previouslyVerified = dshSnap.status === "verified" || dshSnap.previouslyVerified;
        dshSnap = { status: "checking", cycleId, attemptId: 0, previouslyVerified };
        const envelope = envelopeOf(await current.run({ check: "dsh", runtimeId: nodePass.runtimeId }));
        if (envelope === null || runner !== current || envelope.cycleId !== cycleId) return dshSnap;
        if (envelope.outcome === "verified") {
          const payload = envelope.payload as { version?: unknown } | undefined;
          const version = typeof payload?.version === "string" ? payload.version : "";
          const verifiedTarget: VerifiedDshTarget = {
            runtimeId: nodePass.runtimeId,
            version,
            profileId: "factory-brain",
            dshHome: "dedicated",
            workspaceDir: "dedicated",
          };
          dshSnap = {
            status: "verified",
            cycleId,
            attemptId: envelope.attemptId,
            verifiedTarget,
            verifiedDsh: { cycleId, attemptId: envelope.attemptId, verifiedTarget },
            previouslyVerified: true,
            summary: envelope.summary,
          };
        } else {
          dshSnap = {
            status: envelope.outcome,
            cycleId,
            attemptId: envelope.attemptId,
            code: envelope.code,
            previouslyVerified,
            summary: envelope.summary,
          };
        }
        return dshSnap;
      },
      stop() {
        if (runner && dshSnap.status === "checking") {
          const envelope = runner.stop();
          if (envelope) {
            dshSnap = {
              status: "stopped",
              cycleId,
              attemptId: envelope.attemptId,
              code: envelope.code,
              previouslyVerified: dshSnap.previouslyVerified,
            };
          }
        }
      },
    },
    account: {
      state: () => accountSnap,
      reopenSnapshot: () => accountSnap,
      async check(dshPass) {
        const current = runner;
        if (!current || dshSnap.status !== "verified" || dshPass.cycleId !== cycleId) {
          accountSnap = { status: "unverified", cycleId, attemptId: 0, code: "STALE_ATTEMPT", completion: null };
          return accountSnap;
        }
        accountSnap = { status: "checking", cycleId, attemptId: 0, completion: null };
        const envelope = envelopeOf(await current.run({ check: "account", runtimeId: dshPass.verifiedTarget.runtimeId }));
        if (envelope === null || runner !== current || envelope.cycleId !== cycleId) return accountSnap;
        if (envelope.outcome === "verified") {
          const payload = envelope.payload as { account?: unknown } | undefined;
          if (payload?.account === "verified") {
            accountSnap = {
              status: "verified",
              cycleId,
              attemptId: envelope.attemptId,
              summary: envelope.summary,
              completion: { complete: true, cycleId, conversationReady: false, dispatchReady: false },
            };
          } else {
            accountSnap = {
              status: "unauthenticated",
              cycleId,
              attemptId: envelope.attemptId,
              summary: "Foreman 专用 DSH 环境尚未确认账号授权，请在外部登录后重新检查。",
              completion: null,
            };
          }
        } else if (envelope.outcome === "incompatible" && envelope.code === "PROFILE_MISMATCH") {
          accountSnap = {
            status: "profile-mismatch",
            cycleId,
            attemptId: envelope.attemptId,
            code: envelope.code,
            summary: envelope.summary,
            completion: null,
          };
        } else {
          accountSnap = {
            status: envelope.outcome === "stopped" ? "stopped" : "unverified",
            cycleId,
            attemptId: envelope.attemptId,
            code: envelope.code,
            summary: envelope.summary,
            completion: null,
          };
        }
        return accountSnap;
      },
      stop() {
        if (runner && accountSnap.status === "checking") {
          const envelope = runner.stop();
          if (envelope) {
            accountSnap = {
              status: "stopped",
              cycleId,
              attemptId: envelope.attemptId,
              code: envelope.code,
              completion: null,
            };
          }
        }
      },
    },
  };
}
