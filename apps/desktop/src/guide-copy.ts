/**
 * The guide's copy control: the one place a command may reach the clipboard. It writes exactly
 * the step's displayed `command` and never reads the clipboard back, so the copied line cannot
 * differ from what the person sees.
 */
import type { FactoryGuideStep } from "./engine-flow";

export type GuideCopyResult = "copied" | "unconfirmed" | "failed" | "missing";

/** The only clipboard surface this needs; NSH's `Clipboard` satisfies it. */
export interface GuideClipboard {
  writeText(text: string): Promise<"written" | "failed" | "requested">;
}

export const COPY_COMMAND_LABEL = "复制";
export const COPY_COMMAND_ACCESSIBLE_LABEL = "复制命令";
export const COPIED_LABEL = "已复制";
export const COPY_UNCONFIRMED_LABEL = "已请求复制，请确认";
export const COPY_FAILED_LABEL = "复制失败，请手动选择";

/**
 * Copies the step's own command: an absent or empty command writes nothing and reports
 * `missing`; a refused or throwing write reports `failed`; `written` is the only confirmed
 * success, while `requested` means the platform accepted the call without telling whether the
 * clipboard changed, so it is reported as unconfirmed rather than copied.
 */
export async function copyGuideCommand(
  step: Pick<FactoryGuideStep, "command">,
  clipboard: GuideClipboard,
): Promise<GuideCopyResult> {
  const command = step.command;
  if (command === undefined || command.length === 0) return "missing";
  try {
    const result = await clipboard.writeText(command);
    if (result === "written") return "copied";
    return result === "requested" ? "unconfirmed" : "failed";
  } catch {
    return "failed";
  }
}
