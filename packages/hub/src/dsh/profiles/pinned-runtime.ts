/**
 * The pinned runtime the real-runtime suites drive. One resolver, so an override is verified
 * exactly like an install: the executable must exist and its own package manifest must carry
 * `DSH_PIN.version`. A missing or mismatched runtime throws; no suite silently skips.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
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

/** The client entry the pinned installation ships, resolved through the same prefix. */
export function mcpClientEntryOf(executable: string): string {
  const root = join(dirname(dirname(executable)), "node_modules", "@deepseek-ai", "dsh-mcp-client");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    main?: string;
    exports?: Record<string, unknown> | string;
  };
  const exported = manifest.exports;
  const subpath =
    typeof exported === "string"
      ? exported
      : exported === undefined
        ? (manifest.main ?? "lib/index.js")
        : typeof exported["."] === "string"
          ? exported["."]
          : typeof exported["."] === "object" && exported["."] !== null && "default" in exported["."]
            ? String((exported["."] as Record<string, unknown>)["default"])
            : (manifest.main ?? "lib/index.js");
  return join(root, subpath);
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
