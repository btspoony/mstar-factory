import { tokenMatches } from "./token.js";

/**
 * The only page origins allowed to drive the Hub: the Hub itself, and the Tauri webview on the
 * two origins the platform shells report. A browser cannot forge `Origin`, so this is the CSRF
 * half of the gate; the bearer is the other half.
 */
export const ALLOWED_ORIGINS: readonly string[] = [
  "http://127.0.0.1:4270",
  "http://localhost:4270",
  "tauri://localhost",
  "http://tauri.localhost",
];

export type AuthVerdict =
  | "ok"
  | { readonly status: 403; readonly code: "ORIGIN_REFUSED" }
  | { readonly status: 401; readonly code: "UNAUTHORIZED" };

/**
 * Origin first (403), then bearer (401) — a foreign page learns nothing about the token. An absent
 * `Origin` is a non-browser client (CLI, shell) and passes the Origin step; a missing and a wrong
 * token answer identically.
 */
export function authorize(
  input: { readonly origin: string | undefined; readonly authorization: string | undefined },
  token: string,
): AuthVerdict {
  if (input.origin !== undefined && !ALLOWED_ORIGINS.includes(input.origin)) {
    return { status: 403, code: "ORIGIN_REFUSED" };
  }
  if (!tokenMatches(token, input.authorization)) return { status: 401, code: "UNAUTHORIZED" };
  return "ok";
}
