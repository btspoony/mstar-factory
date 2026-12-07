/**
 * The pinned runtime the real-runtime suites drive. One resolver, so an override is verified
 * exactly like an install: the executable must exist and its own package manifest must carry
 * `DSH_PIN.version`. A missing or mismatched runtime throws; no suite silently skips.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MCP_CLIENT_PACKAGE, resolveMcpClientEntry } from "../mcp-client-entry.ts";
import { DSH_PIN } from "../pin.ts";

export interface PinnedRuntime {
  /** Absolute `<prefix>/node_modules/@deepseek-ai/dsh/lib/bin.js`. */
  readonly executable: string;
  /** The client root inside the same installation: the plugin imports exactly this copy. */
  readonly mcpClientEntry: string;
  readonly version: string;
}

/** The manifest of the package that owns `lib/bin.js`; the version authority even for an override. */
function versionOf(executable: string): string {
  const manifest = join(dirname(dirname(executable)), "package.json");
  return (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;
}

/** The client entry the pinned installation resolves, by the same algorithm production uses. */
export function mcpClientEntryOf(executable: string): string {
  try {
    return resolveMcpClientEntry(executable);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`the pinned runtime at ${executable} does not ship ${MCP_CLIENT_PACKAGE}: ${reason}`);
  }
}

function globalDsh(): string | null {
  const root = spawnSync("npm", ["root", "-g"], { encoding: "utf8", timeout: 15_000 });
  if (root.status !== 0) return null;
  return join(root.stdout.trim(), "@deepseek-ai", "dsh", "lib", "bin.js");
}

/**
 * Resolve the pinned runtime. `MSTAR_TEST_DSH_EXECUTABLE` wins, and is still version-checked: an
 * override pointing at another release fails the suite instead of quietly changing what is proven.
 */
export function pinnedRuntime(): PinnedRuntime {
  const executable = process.env["MSTAR_TEST_DSH_EXECUTABLE"] ?? globalDsh();
  if (executable === null) {
    throw new Error(
      `MSTAR_TEST_DSH_EXECUTABLE is required: no @deepseek-ai/dsh ${DSH_PIN.version} installation was found`,
    );
  }
  if (!existsSync(executable)) throw new Error(`the pinned runtime does not exist: ${executable}`);
  const version = versionOf(executable);
  if (version !== DSH_PIN.version) {
    throw new Error(`the runtime at ${executable} is dsh ${version}; the pin requires ${DSH_PIN.version}`);
  }
  return { executable, mcpClientEntry: mcpClientEntryOf(executable), version };
}
