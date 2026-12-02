import { readdirSync, rmSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import type { ManagedHome } from "./managed-home.ts";
import { DSH_PIN } from "./pin.ts";
import { canonicalPath } from "./snapshot.ts";

export const DSH_PACKAGE = "@deepseek-ai/dsh";
export const RUNTIME_DIR = "runtime";
export const STAGING_PREFIX = ".staging-";
export const OLD_PREFIX = "runtime.old-";
export const NPM_CACHE_DIR = ".npm-cache";
export const RUNTIME_PACKAGE_JSON = '{"name":"mstar-dsh-runtime","private":true,"version":"0.0.0"}\n';

export type InstallCode =
  | "DSH_INSTALL_NPM_MISSING"
  | "DSH_INSTALL_FAILED"
  | "DSH_INSTALL_TIMEOUT"
  | "DSH_INSTALL_INCOMPLETE"
  | "DSH_INSTALL_VERSION_MISMATCH"
  | "DSH_INSTALL_STAGING_POLLUTED"
  | "DSH_INSTALL_PUBLISH_FAILED"
  | "DSH_INSTALL_HOME_CHANGED";

export interface InstalledRuntime {
  readonly executable: string;
  readonly version: string;
}

export type InstallStatus = "installed" | "satisfied";

export type InstallResult =
  | { readonly ok: true; readonly status: InstallStatus; readonly runtime: InstalledRuntime }
  | { readonly ok: false; readonly code: InstallCode; readonly message: string };

/** The published unit's entry: the `DshTarget.executable` shape with `prefix = <home>/runtime`. */
export function runtimeExecutable(home: ManagedHome): string {
  return join(home.identity.path, RUNTIME_DIR, "node_modules", DSH_PACKAGE, "lib", "bin.js");
}

/**
 * The npm CLI of the Hub's own Node distribution, never a `PATH` lookup. The canonical spelling of
 * `node` is what makes a symlinked interpreter (a version manager, Homebrew) resolve to its
 * distribution; an absent `node` spelling keeps its path arithmetic so a test can name one.
 */
export function npmCliPath(node: string = process.execPath, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return win32.join(win32.dirname(win32.resolve(node)), "node_modules", "npm", "bin", "npm-cli.js");
  }
  return join(dirname(dirname(canonicalPath(node))), "lib", "node_modules", "npm", "bin", "npm-cli.js");
}

/** Removes only this Hub's `<home>/.staging-*` and `<home>/runtime.old-*` directories and links. */
export function removeResidue(home: ManagedHome): void {
  for (const entry of readdirSync(home.identity.path, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (!entry.name.startsWith(STAGING_PREFIX) && !entry.name.startsWith(OLD_PREFIX)) continue;
    rmSync(join(home.identity.path, entry.name), { recursive: true, force: true });
  }
}
