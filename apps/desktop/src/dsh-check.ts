/**
 * What an external DSH installation must prove before the environment stage can
 * advance: the locked release, a composition that enables no L3 shell or subagent
 * row, and a dedicated Foreman workspace with an isolated `DSH_HOME`. Only a fresh,
 * cycle-bound `HostProof` answer counts; a version string, lock file or directory
 * never does, and an unreadable answer is `unverified` rather than absent.
 */
import { redactHostText, type HostProofEnvelope, type HostProofReasonCode } from "./host-proof";

/** The L3 rows a Foreman profile may never enable. Copied from the lock-time Hub
 * contract as evidence; the desktop app never imports the Hub package. */
export const FOREMAN_DISALLOWED_L3_ROWS: readonly string[] = [
  "tool-bash",
  "tool-pwsh",
  "tool-fs",
  "tool-fs-search",
  "tool-workflow",
  "tool-terminal",
  "tool-cordis",
];

/** The row families covered by the same rule (`tool-subagent`, `tool-subagent-x`). */
export const FOREMAN_DISALLOWED_L3_PREFIXES: readonly string[] = ["tool-subagent"];

/** One row of the effective composition as the probe prints it. */
export interface ExternalCompositionRow {
  readonly id: string;
  readonly disabled?: boolean;
}

/** The opaque identities and effective composition one native `dsh` answer may carry.
 * Every field is optional: the wire is untrusted, and P53's probe validates canonical
 * paths and isolation natively before it answers `verified`, so an answer that omits a
 * row tree is still the probe's own attestation rather than a lock-file echo. */
export interface ExternalDshPayload {
  readonly runtimeId?: string;
  readonly version?: string;
  readonly profileId?: string;
  readonly dshHome?: string;
  readonly workspaceDir?: string;
  readonly isDedicatedHome?: boolean;
  readonly isDedicatedWorkspace?: boolean;
  readonly effectiveRows?: readonly ExternalCompositionRow[];
}

/** What the current verification cycle expects: the locked release and the opaque node
 * target an earlier `node` attempt proved. */
export interface DshExpectation {
  readonly dshVersion: string;
  readonly cycleId: string;
  readonly runtimeId: string;
  /** The profile the setup targets; enforced only when the answer names one. */
  readonly profileId?: string;
}

/** `NODE_PREREQUISITE_MISSING` is this stage's own refusal: no host answered it. */
export type DshCheckCode = HostProofReasonCode | "NODE_PREREQUISITE_MISSING";

export type DshCheckStatus = "verified" | "missing" | "incompatible" | "unverified" | "stopped";

/** What a current pass binds for the account stage: opaque identities, never paths. */
export interface VerifiedDshTarget {
  readonly runtimeId: string;
  readonly version: string;
  readonly profileId: string | null;
  readonly dshHome: string | null;
  readonly workspaceDir: string | null;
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

function readableRows(value: unknown): readonly ExternalCompositionRow[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const rows: ExternalCompositionRow[] = [];
  for (const row of value as readonly unknown[]) {
    if (row === null || typeof row !== "object") return null;
    const fields = row as Record<string, unknown>;
    const id = fields["id"];
    const disabled = fields["disabled"];
    if (typeof id !== "string" || id.length === 0) return null;
    if (disabled !== undefined && typeof disabled !== "boolean") return null;
    rows.push(disabled === undefined ? { id } : { id, disabled });
  }
  return rows;
}

/** The row rule the lock-time contract states: a disallowed L3 row must be absent or disabled. */
function violatesForemanComposition(rows: readonly ExternalCompositionRow[]): boolean {
  return rows.some(
    (row) =>
      row.disabled !== true &&
      (FOREMAN_DISALLOWED_L3_ROWS.includes(row.id) ||
        FOREMAN_DISALLOWED_L3_PREFIXES.some((prefix) => row.id.startsWith(prefix))),
  );
}

/** `~/.dsh` and any path ending in `/.dsh` is the ambient personal home, never the target. */
function isAmbientHome(home: string): boolean {
  return /(^|\/)\.dsh\/?$/.test(home);
}

/** One `dsh` answer turned into the environment stage's verdict: only a current-cycle,
 * locked-version, query-only, dedicated-target answer is `verified`. */
export function evaluateExternalDshProof(
  envelope: HostProofEnvelope<ExternalDshPayload>,
  expected: DshExpectation,
): DshCheckResult {
  const summary = redactHostText(envelope.summary);
  if (envelope.cycleId !== expected.cycleId) {
    return unverified("the dsh answer belongs to another verification cycle");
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
  if (payload === undefined || version === null || payload.runtimeId !== expected.runtimeId) {
    return unverified("the dsh answer names no locked version for the proven runtime");
  }
  if (version !== expected.dshVersion) {
    return { status: "incompatible", code: "VERSION_MISMATCH", summary, observedVersion: version };
  }

  if (payload.effectiveRows !== undefined) {
    const rows = readableRows(payload.effectiveRows);
    if (rows === null) return unverified("the dsh answer carried no readable effective composition");
    if (violatesForemanComposition(rows)) {
      return { status: "incompatible", code: "COMPOSITION_MISMATCH", summary, observedVersion: version };
    }
  }

  const profileId = text(payload.profileId);
  const dshHome = text(payload.dshHome);
  const workspaceDir = text(payload.workspaceDir);
  const sharedTarget = dshHome !== null && workspaceDir !== null && dshHome === workspaceDir;
  const wrongProfile = profileId !== null && expected.profileId !== undefined && profileId !== expected.profileId;
  if (
    payload.isDedicatedHome === false ||
    payload.isDedicatedWorkspace === false ||
    (dshHome !== null && isAmbientHome(dshHome)) ||
    sharedTarget ||
    wrongProfile
  ) {
    return { status: "incompatible", code: "PROFILE_MISMATCH", summary, observedVersion: version };
  }

  return {
    status: "verified",
    code: null,
    summary,
    observedVersion: version,
    verifiedTarget: { runtimeId: expected.runtimeId, version, profileId, dshHome, workspaceDir },
  };
}
