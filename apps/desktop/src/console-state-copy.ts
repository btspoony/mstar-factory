import type { ConsoleViewId } from "./console-state-ports";
import type { CanvasNodeStatus } from "./console-state-v3";
import type { SceneExchangeKind } from "./components/scene-ir-contract";

export type DetailMode = boolean;

export const DEFAULT_ASSISTANT_NAME = "小星";
export const MAX_ASSISTANT_NAME_LENGTH = 12;

/** Trims input, rejects empty strings, and clamps to `MAX_ASSISTANT_NAME_LENGTH`. */
export function normalizeAssistantName(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const clamped = trimmed.slice(0, MAX_ASSISTANT_NAME_LENGTH).trim();
  return clamped.length === 0 ? null : clamped;
}

const NAV_LABELS: Readonly<Record<ConsoleViewId, string>> = {
  canvas: "全局画布",
  repos: "项目与仓库",
  memory: "记忆与经验",
  team: "团队分工",
  list: "清单视图",
  settings: "偏好设置",
};

export function navTabLabel(id: ConsoleViewId, detailMode: boolean): string {
  void detailMode;
  const label = NAV_LABELS[id];
  return label === undefined ? String(id) : label;
}

export function bossRoleLabel(rawRole: string, detailMode: boolean): string {
  void detailMode;
  switch (rawRole.trim().toLowerCase()) {
    case "foreman":
    case "orche":
      return "工头";
    case "pm":
      return "项目经理";
    case "mgr":
      return "验证管家";
    case "drt":
      return "执行席位";
    default:
      return rawRole;
  }
}

export function bossMachineLabel(rawName: string, detailMode: boolean): string {
  if (detailMode) return rawName;
  const lower = rawName.trim().toLowerCase();
  if (lower === "local" || lower.startsWith("local ·")) return "本机电脑";
  if (lower.startsWith("local-mini")) return "工作室 Mini";
  if (lower.startsWith("gcp-vps")) return "云端主机";
  return rawName;
}

export function attentionLocateLabel(count: number): string {
  const safe = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  return safe > 0 ? `${safe} 项需关注 · 点击定位` : "0 项需关注 · 全部平稳";
}

export const HC_LABEL_SYNC_UNAVAILABLE_NOTICE = "当前连接暂不支持切换 hc label 同步开关。";

export function exchangeCategoryLabel(kind: SceneExchangeKind): "同步" | "核验" | "任务" | "结论" {
  switch (kind) {
    case "sync":
    case "memo":
      return "同步";
    case "question":
      return "核验";
    case "task":
      return "任务";
    case "verdict":
    case "report":
      return "结论";
  }
}

export function bossStatusLabel(status: CanvasNodeStatus, detailMode: boolean): string {
  if (detailMode) {
    switch (status) {
      case "running":
        return "running";
      case "attention":
        return "attention (L2)";
      case "blocked":
        return "blocked";
      case "done":
        return "done";
      default:
        return String(status);
    }
  }
  switch (status) {
    case "running":
      return "进行中";
    case "attention":
      return "等你拿主意";
    case "blocked":
      return "卡住了";
    case "done":
      return "已完成";
    default:
      return String(status);
  }
}

const FENCED_CLOSED = /^[ \t]*```[ \t]*mstar-intent(?![\w-])[^\r\n]*\r?\n[\s\S]*?^[ \t]*```[ \t]*(?:\r?\n|$)/gim;
const FENCED_OPEN = /^[ \t]*```[ \t]*mstar-intent(?![\w-])[^\r\n]*\r?\n[\s\S]*$/gim;
const TAGGED_BLOCK = /<mstar-intent(?:\/v1)?>[\s\S]*?<\/mstar-intent\s*>/gi;
const BARE_JSON_BLOCK = /^[ \t]*mstar-intent(?:\/v1)?[ \t]*:?[ \t]*\r?\n[ \t]*(?:\{[^\n]*\}|\{[\s\S]*?\n\})[ \t]*(?:\r?\n|$)/gim;
const BARE_INLINE_JSON = /^[ \t]*mstar-intent(?:\/v1)?[ \t]*:[ \t]*\{[^\n]*\}[ \t]*(?:\r?\n|$)/gim;

/** Removes protocol-only mstar-intent blocks from display text while leaving the remaining prose intact. */
export function stripMstarIntentBlock(text: string): string {
  if (!/mstar-intent/i.test(text)) return text;
  const next = text
    .replace(FENCED_CLOSED, "")
    .replace(FENCED_OPEN, "")
    .replace(TAGGED_BLOCK, "")
    .replace(BARE_JSON_BLOCK, "")
    .replace(BARE_INLINE_JSON, "")
    .replace(/\n{3,}/g, "\n\n");
  return next === text ? text : next.trim();
}
