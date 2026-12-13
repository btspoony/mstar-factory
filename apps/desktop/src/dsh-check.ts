/**
 * What an external DSH installation must prove before the environment stage can
 * advance: the locked release, a composition that enables no L3 shell or subagent
 * row, and a dedicated Foreman workspace with an isolated `DSH_HOME`. Only a fresh,
 * cycle-bound `HostProof` answer counts; a version string, lock file or directory
 * never does, and an unreadable answer is `unverified` rather than absent.
 */
import {
  dshInstallCommand,
  dshInstallSteps,
  RECOVERY_STEPS,
  RETURN_STEP,
  TERMINAL_STEP,
  type ExternalGuidanceStep,
} from "./external-guidance";
import { redactHostText, type HostProofEnvelope, type HostProofReasonCode } from "./host-proof";

/** The opaque identities one native `dsh` answer carries: the runtime an earlier node
 * attempt proved, the locked version, and the dedicated profile's target. Every field is
 * optional because the wire is untrusted: an answer that omits any of them is
 * `unverified`, never a verified pass with a null target. The composition itself is the
 * probe's own refusal, so no row data crosses this seam. */
export interface ExternalDshPayload {
  readonly runtimeId?: string;
  readonly version?: string;
  readonly profileId?: string;
  readonly dshHome?: string;
  readonly workspaceDir?: string;
}

/** What the current verification cycle expects: the locked release, the query-only profile the
 * build ships, and the opaque node target an earlier `node` attempt proved. */
export interface DshExpectation {
  readonly dshVersion: string;
  readonly cycleId: string;
  readonly runtimeId: string;
  /** The locked profile identity, supplied by the caller's dependency block. */
  readonly profileId: string;
}

/** `NODE_PREREQUISITE_MISSING` is this stage's own refusal: no host answered it. */
export type DshCheckCode = HostProofReasonCode | "NODE_PREREQUISITE_MISSING";

export type DshCheckStatus = "verified" | "missing" | "incompatible" | "unverified" | "stopped";

/** Which dedicated-target gap the answer named, when the composition itself is the blocker.
 * A version mismatch is not a profile gap: replacing DSH is then the only supported remedy. */
export type DshProfileGap = "missing" | "unsafe" | "composition";

/** What a current pass binds for the account stage: opaque identities, never paths, and
 * never null — a receipt that cannot name them is unverified. */
export interface VerifiedDshTarget {
  readonly runtimeId: string;
  readonly version: string;
  readonly profileId: string;
  readonly dshHome: string;
  readonly workspaceDir: string;
}

export interface DshCheckResult {
  readonly status: DshCheckStatus;
  readonly code: DshCheckCode | null;
  readonly summary: string;
  readonly observedVersion: string | null;
  /** The dedicated-target gap this answer proved; null for every other outcome. */
  readonly profile: DshProfileGap | null;
  readonly verifiedTarget?: VerifiedDshTarget;
}

/** Read-only manual guidance: data the console renders, never an opener, callback or
 * command runner. Same shape as P54's `ExternalGuidance`, so one renderer serves both
 * environment stages and the commands stay the user's to run. */
export interface DshGuidance {
  readonly kind: "missing" | "incompatible" | "unverified";
  readonly heading: string;
  readonly steps: readonly ExternalGuidanceStep[];
  readonly references: { readonly node: string; readonly dsh: string };
}

/** A version replacement names the pin; a profile or composition gap has no supported install
 * route in this build, so it keeps its own heading and claims no command. */
function guidanceFor(
  kind: DshGuidance["kind"],
  reference: DshGuidance["references"],
  code: DshCheckCode | null,
): { readonly heading: string; readonly steps: readonly ExternalGuidanceStep[] } {
  if (kind === "missing") {
    return { heading: "安装 DSH", steps: dshInstallSteps(reference) };
  }
  if (kind === "unverified") {
    return { heading: "重新确认 DSH", steps: RECOVERY_STEPS };
  }
  if (code === "VERSION_MISMATCH") {
    return {
      heading: "更换 DSH 版本",
      steps: [
        TERMINAL_STEP,
        {
          title: "替换为锁定版本",
          detail: `用 DSH ${reference.dsh} 替换当前安装；这会覆盖当前 Node 全局目录里的 dsh 命令。`,
          command: dshInstallCommand(reference),
        },
        RETURN_STEP,
      ],
    };
  }
  if (code === "PROFILE_UNSAFE") {
    return {
      heading: "修复专用配置目录",
      steps: [
        {
          title: "检查专用配置目录",
          detail: "专用配置目录可能被其他用户或链接占用，应用无法安全使用它；请先修复目录归属，再回到应用重新检查。",
        },
        RETURN_STEP,
      ],
    };
  }
  if (code === "COMPOSITION_MISMATCH") {
    return {
      heading: "检查现有专用配置",
      steps: [
        {
          title: "确认现有配置",
          detail: "现有 Foreman 专用配置不符合要求；请在外部准备符合要求的专用配置，应用只读取检查结果。",
        },
        RETURN_STEP,
      ],
    };
  }
  if (code === "PROFILE_MISSING") {
    // The target itself is missing: the journey may offer its deliberate one-click creation.
    return {
      heading: "创建 Foreman 专用配置",
      steps: [
        {
          title: "确认已有组件",
          detail: "Node.js 和 DSH 已找到，还差 Foreman 专用配置。",
        },
        {
          title: "创建专用配置",
          detail: "点击下方「创建 Foreman 配置」；应用只创建缺少的专用配置，已有文件保持不变。",
        },
        RETURN_STEP,
      ],
    };
  }
  // Any other configured-but-unusable profile is not offered for automatic creation.
  return {
    heading: "检查现有专用配置",
    steps: [
      {
        title: "确认现有配置",
        detail: "现有 Foreman 专用配置不符合要求；请在外部准备符合要求的专用配置，应用只读取检查结果。",
      },
      RETURN_STEP,
    ],
  };
}

/** The manual steps for one DSH state; `reference` is `releaseLock()`. */
export function buildDshGuidance(
  kind: DshGuidance["kind"],
  reference: DshGuidance["references"],
  code: DshCheckCode | null = null,
): DshGuidance {
  const { heading, steps } = guidanceFor(kind, reference, code);
  return {
    kind,
    heading,
    steps,
    references: { node: reference.node, dsh: reference.dsh },
  };
}

function unverified(summary: string): DshCheckResult {
  return {
    status: "unverified",
    code: "MALFORMED_RESPONSE",
    summary: redactHostText(summary),
    observedVersion: null,
    profile: null,
  };
}

/** The profile gap a code names; a version code never is one, so it cannot offer a target repair. */
function profileGapOf(code: DshCheckCode | null): DshProfileGap | null {
  switch (code) {
    case "PROFILE_MISSING":
      return "missing";
    case "PROFILE_UNSAFE":
      return "unsafe";
    case "COMPOSITION_MISMATCH":
      return "composition";
    default:
      return null;
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** The probe's opaque target identity: 16 hex characters, never a path or a claim. */
function opaque(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{16}$/.test(value) ? value : null;
}

/** One `dsh` answer turned into the environment stage's verdict: only a current-cycle,
 * locked-version, query-only, dedicated-target answer is `verified`. */
export function evaluateExternalDshProof(
  envelope: HostProofEnvelope<ExternalDshPayload>,
  expected: DshExpectation,
): DshCheckResult {
  const summary = redactHostText(envelope.summary);
  if (envelope.cycleId !== expected.cycleId) {
    return { status: "unverified", code: "STALE_ATTEMPT", summary, observedVersion: null, profile: null };
  }
  if (envelope.outcome === "missing") {
    return { status: "missing", code: envelope.code ?? "MISSING_TOOL", summary, observedVersion: null, profile: null };
  }
  if (envelope.outcome === "incompatible") {
    const code = envelope.code ?? "COMPOSITION_MISMATCH";
    return { status: "incompatible", code, summary, observedVersion: null, profile: profileGapOf(code) };
  }
  if (envelope.outcome === "stopped") {
    return { status: "stopped", code: envelope.code ?? "STOPPED_BY_USER", summary, observedVersion: null, profile: null };
  }
  if (envelope.outcome !== "verified") {
    return { status: "unverified", code: envelope.code ?? "MALFORMED_RESPONSE", summary, observedVersion: null, profile: null };
  }

  const payload = envelope.payload;
  const version = text(payload?.version);
  const profileId = text(payload?.profileId);
  const dshHome = opaque(payload?.dshHome);
  const workspaceDir = opaque(payload?.workspaceDir);
  if (
    payload === undefined ||
    version === null ||
    profileId === null ||
    dshHome === null ||
    workspaceDir === null ||
    payload.runtimeId !== expected.runtimeId
  ) {
    return unverified("the dsh answer does not name the locked version, profile and dedicated target of the proven runtime");
  }
  // A personal profile can satisfy every other shape; it is not the locked query-only profile,
  // so it is malformed evidence for this check and never a verified target.
  if (profileId !== expected.profileId) {
    return unverified("the dsh answer names a profile other than the locked query-only profile");
  }
  if (version !== expected.dshVersion) {
    return { status: "incompatible", code: "VERSION_MISMATCH", summary, observedVersion: version, profile: null };
  }
  if (dshHome === workspaceDir) {
    return unverified("the dsh answer names one target identity as both the dedicated home and workspace");
  }

  return {
    status: "verified",
    code: null,
    summary,
    observedVersion: version,
    profile: null,
    verifiedTarget: { runtimeId: expected.runtimeId, version, profileId, dshHome, workspaceDir },
  };
}
