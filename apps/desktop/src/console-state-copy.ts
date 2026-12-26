import type { ConsoleViewId } from "./console-state-ports";
import type { CanvasNodeStatus } from "./console-state-v3";

export type DetailMode = boolean;

const NAV_LABELS: Readonly<Record<ConsoleViewId, { boss: string; expert: string }>> = {
  canvas: { boss: "全局看板", expert: "画布总览" },
  templates: { boss: "团队分工", expert: "工作安排模板" },
  list: { boss: "列表视图", expert: "清单兜底" },
  settings: { boss: "偏好设置", expert: "驱动与设置" },
};

export function navTabLabel(id: ConsoleViewId, detailMode: boolean): string {
  const entry = NAV_LABELS[id];
  if (entry === undefined) return String(id);
  return detailMode ? entry.expert : entry.boss;
}

export function bossRoleLabel(rawRole: string, detailMode: boolean): string {
  void detailMode;
  switch (rawRole.trim().toLowerCase()) {
    case "foreman":
    case "orche":
      return "总管";
    case "pm":
      return "开发";
    case "mgr":
      return "核验";
    case "drt":
      return "专项";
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
