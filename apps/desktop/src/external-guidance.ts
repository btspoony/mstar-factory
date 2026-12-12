/**
 * Read-only explanations of the external setup the user performs themselves. Nothing here opens a
 * browser or a terminal, and nothing asks for a credential value.
 */

export interface ExternalGuidanceItem {
  readonly term: string;
  readonly detail: string;
}

export interface ExternalGuidance {
  readonly summary: string;
  readonly items: readonly ExternalGuidanceItem[];
}

/** Where account authorization happens, and what the application does not own. */
export const ACCOUNT_EXTERNAL_GUIDANCE: ExternalGuidance = {
  summary: "账号授权只在专用的 Foreman DSH 环境中由你本人完成；应用不会打开网页，也不会读取或保存凭据。",
  items: [
    {
      term: "专用环境",
      detail: "请在 Foreman 专用的 DSH 配置与工作区中完成授权；你日常使用的 DSH 不受影响。",
    },
    {
      term: "返回检查",
      detail: "在外部完成授权后回到这里选择「检查账号」。只有本次检查拿到的账号应答才算通过，之前的成功记录不能代替。",
    },
  ],
};
