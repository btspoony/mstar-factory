/**
 * What an external DSH installation must prove before the environment stage can
 * advance: the locked release, a composition that enables no L3 shell or subagent
 * row, and a dedicated Foreman workspace with an isolated `DSH_HOME`. Only a fresh,
 * cycle-bound `HostProof` answer counts; a version string, lock file or directory
 * never does, and an unreadable answer is `unverified` rather than absent.
 */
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
  readonly verifiedTarget?: VerifiedDshTarget;
}

/** One manual step: text the user acts on, with an optional line they may copy. */
export interface DshGuidanceStep {
  readonly title: string;
  readonly detail: string;
  readonly command?: string;
}

/** Read-only manual guidance: data the console renders, never an opener, callback or
 * command runner. Same shape as P54's `ExternalGuidance`, so one renderer serves both
 * environment stages and the commands stay the user's to run. */
export interface DshGuidance {
  readonly kind: "missing" | "incompatible" | "unverified";
  readonly heading: string;
  readonly steps: readonly DshGuidanceStep[];
  readonly references: { readonly node: string; readonly dsh: string };
  readonly note: string;
}

const NOTE = "应用不会安装、升级、切换或清理你的 Node 和 DSH,不读取 profile 内的凭据,也不会执行这里显示的命令。";

const RECHECK: DshGuidanceStep = {
  title: "回到应用重新检查",
  detail: "在外部完成准备后回到应用重新检查;旧结果不算数,本次状态只来自应用自己发起的探测。",
};

const GUIDANCE: Record<
  DshGuidance["kind"],
  { readonly heading: string; readonly steps: readonly DshGuidanceStep[] }
> = {
  missing: {
    heading: "没有找到可用的 DSH",
    steps: [
      {
        title: "确认默认 shell 能找到 DSH",
        detail: "在终端里手动运行下面的命令,能看到路径即可。",
        command: "command -v node; command -v dsh",
      },
      {
        title: "准备锁定的 DSH",
        detail: "应用不安装 DSH:请在你自己受支持的 Node 环境里准备锁定版本。",
        command: "dsh --version",
      },
      RECHECK,
    ],
  },
  incompatible: {
    heading: "当前 DSH 版本或 profile 组合不符合要求",
    steps: [
      {
        title: "核对 DSH 版本",
        detail: "需要升级或降级时由你自己在外部完成;应用不会替换你的工具。",
        command: "dsh --version",
      },
      {
        title: "核对专用 DSH_HOME",
        detail: "必须是专用于 Foreman 的目录:不能是 ~/.dsh,也不能与你的个人工作目录共用。",
        command: 'echo "$DSH_HOME"',
      },
      {
        title: "核对 profile 组合",
        detail:
          "该 profile 的 cordis.patch.yml 只保留 credentials、authorization、deepseek-account、factory-brain-check 四行,且没有任何启用的 tool-* 或 tool-subagent* 行。",
      },
      RECHECK,
    ],
  },
  unverified: {
    heading: "无法确认当前 DSH",
    steps: [
      {
        title: "在一个新的默认 shell 里确认",
        detail: "本次没有得到可用的 DSH 应答——既不表示未安装,也不表示可用。",
        command: "command -v node; command -v dsh",
      },
      {
        title: "核对版本与专用 profile",
        detail: "反复失败时按“不兼容”的步骤核对 DSH 版本、专用 DSH_HOME 与 profile 组合。",
        command: "dsh --version",
      },
      RECHECK,
    ],
  },
};

/** The manual steps for one DSH state; `reference` is `releaseLock()`. */
export function buildDshGuidance(
  kind: DshGuidance["kind"],
  reference: DshGuidance["references"],
): DshGuidance {
  const { heading, steps } = GUIDANCE[kind];
  return {
    kind,
    heading,
    steps,
    references: { node: reference.node, dsh: reference.dsh },
    note: NOTE,
  };
}

function unverified(summary: string): DshCheckResult {
  return { status: "unverified", code: "MALFORMED_RESPONSE", summary: redactHostText(summary), observedVersion: null };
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
    return { status: "unverified", code: "STALE_ATTEMPT", summary, observedVersion: null };
  }
  if (envelope.outcome === "missing") {
    return { status: "missing", code: envelope.code ?? "MISSING_TOOL", summary, observedVersion: null };
  }
  if (envelope.outcome === "incompatible") {
    return { status: "incompatible", code: envelope.code ?? "COMPOSITION_MISMATCH", summary, observedVersion: null };
  }
  if (envelope.outcome === "stopped") {
    return { status: "stopped", code: envelope.code ?? "STOPPED_BY_USER", summary, observedVersion: null };
  }
  if (envelope.outcome !== "verified") {
    return { status: "unverified", code: envelope.code ?? "MALFORMED_RESPONSE", summary, observedVersion: null };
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
    return { status: "incompatible", code: "VERSION_MISMATCH", summary, observedVersion: version };
  }
  if (dshHome === workspaceDir) {
    return unverified("the dsh answer names one target identity as both the dedicated home and workspace");
  }

  return {
    status: "verified",
    code: null,
    summary,
    observedVersion: version,
    verifiedTarget: { runtimeId: expected.runtimeId, version, profileId, dshHome, workspaceDir },
  };
}
