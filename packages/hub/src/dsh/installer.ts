import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { guardedEnv } from "./guard.ts";
import type { ManagedHome } from "./managed-home.ts";
import { DSH_PIN } from "./pin.ts";
import { collectTree, launchTree, OUTPUT_LIMIT_BYTES } from "./process.ts";
import { redact } from "./redact.ts";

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

export type InstallRefusal = { readonly ok: false; readonly code: InstallCode; readonly message: string };

/** The npm command seam: production is the `launchTree` child; tests replace it. */
export type InstallRun = (
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  deadlineMs: number,
) => Promise<{ readonly code: number | null; readonly stderr: string }>;

export interface InstallOptions {
  /** Tests only: an isolated local registry; production leaves it undefined. */
  readonly registry?: string;
  /** Default 10 minutes. */
  readonly installDeadlineMs?: number;
  /** The npm command seam; production is `launchTree` + `collectTree`. */
  readonly run?: InstallRun;
}

/** A version probe has no reason to outlive 5 s. */
export const VERSION_PROBE_TIMEOUT_MS = 5_000;

const INSTALL_DEADLINE_MS = 600_000;
/** Enough of a failed child's stderr to explain it; metered in bytes, like the guard's. */
const STDERR_LIMIT_BYTES = 8_192;
/** The redacted tail a failure message carries. */
const STDERR_TAIL_CHARS = 2_000;
/** The exact entries a verified staging root may hold. */
const STAGING_ALLOWLIST: readonly string[] = [
  "package.json",
  "package-lock.json",
  "node_modules",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
];
const NOTICES: readonly string[] = ["LICENSE", "THIRD_PARTY_NOTICES.md"];

/** The published unit's entry: the `DshTarget.executable` shape with `prefix = <home>/runtime`. */
export function runtimeExecutable(home: ManagedHome): string {
  return join(home.identity.path, RUNTIME_DIR, "node_modules", DSH_PACKAGE, "lib", "bin.js");
}

/**
 * The npm CLI of the Hub's own Node distribution, never a `PATH` lookup. `node` is canonicalized
 * (production `realpathSync`) so a symlinked interpreter resolves to the distribution that owns
 * npm; tests inject an identity or mapping seam for synthetic platform paths.
 */
export function npmCliPath(
  node: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
  canonicalize: (path: string) => string = realpathSync,
): string {
  if (platform === "win32") {
    return win32.join(win32.dirname(canonicalize(node)), "node_modules", "npm", "bin", "npm-cli.js");
  }
  return join(dirname(dirname(canonicalize(node))), "lib", "node_modules", "npm", "bin", "npm-cli.js");
}

/** Removes only this Hub's `<home>/.staging-*` and `<home>/runtime.old-*` directories and links. */
export function removeResidue(home: ManagedHome): void {
  for (const entry of readdirSync(home.identity.path, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (!entry.name.startsWith(STAGING_PREFIX) && !entry.name.startsWith(OLD_PREFIX)) continue;
    rmSync(join(home.identity.path, entry.name), { recursive: true, force: true });
  }
}

/** The exact-pin npm install; a test registry is the only caller-supplied source. */
export function npmInstallArgs(npmCli: string, staging: string, registry?: string): readonly string[] {
  const args = [
    npmCli,
    "install",
    "--prefix",
    staging,
    "--save-exact",
    "--omit=dev",
    "--engine-strict",
    "--no-audit",
    "--no-fund",
    "--loglevel=error",
  ];
  if (registry !== undefined) args.push("--registry", registry);
  args.push(`${DSH_PACKAGE}@${DSH_PIN.version}`);
  return args;
}

/** The npm child's allowlist: no `NODE_OPTIONS`, provider key or Hub bearer is inherited. */
export function npmInstallEnv(staging: string, cacheDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {
    HOME: staging,
    npm_config_cache: cacheDir,
    npm_config_update_notifier: "false",
  };
  if (env.PATH !== undefined) child.PATH = env.PATH;
  if (env.TMPDIR !== undefined) child.TMPDIR = env.TMPDIR;
  return child;
}

/** The staging root's entries, in `readdir` order. */
export function stagingEntries(staging: string): string[] {
  return readdirSync(staging);
}

const defaultInstallRun: InstallRun = async (argv, env, deadlineMs) => {
  const child = launchTree(process.execPath, argv, { env, deadlineMs });
  const collected = await collectTree(child, { stdoutBytes: OUTPUT_LIMIT_BYTES, stderrBytes: STDERR_LIMIT_BYTES });
  if (child.spawnError !== undefined) throw child.spawnError;
  // A null exit is the deadline's tree kill, not a child exit.
  return { code: child.deadline.expired ? null : collected.exit.code, stderr: collected.stderr };
};

function refuse(code: InstallCode, detail: string): InstallRefusal {
  return { ok: false, code, message: `${code}: ${detail}` };
}

/**
 * Installs the exact pin into `<home>/.staging-<pid>` and verifies it; publication is Task 4's
 * `ensureInstalled`. Every failure removes its staging directory.
 */
export async function stageRuntime(
  home: ManagedHome,
  options: InstallOptions = {},
): Promise<{ readonly ok: true; readonly staging: string } | InstallRefusal> {
  removeResidue(home);
  const staging = join(home.identity.path, `${STAGING_PREFIX}${process.pid}`);
  mkdirSync(staging);
  const failed = (code: InstallCode, detail: string): InstallRefusal => {
    rmSync(staging, { recursive: true, force: true });
    return refuse(code, detail);
  };

  try {
    const npmCli = npmCliPath();
    // The injected seam replaces npm entirely, so only the production child needs the file.
    if (options.run === undefined && !existsSync(npmCli)) return failed("DSH_INSTALL_NPM_MISSING", npmCli);
    writeFileSync(join(staging, "package.json"), RUNTIME_PACKAGE_JSON);

    const deadlineMs = options.installDeadlineMs ?? INSTALL_DEADLINE_MS;
    const run = options.run ?? defaultInstallRun;
    let outcome: { readonly code: number | null; readonly stderr: string };
    try {
      outcome = await run(
        npmInstallArgs(npmCli, staging, options.registry),
        npmInstallEnv(staging, join(home.identity.path, NPM_CACHE_DIR), process.env),
        deadlineMs,
      );
    } catch (error) {
      return failed("DSH_INSTALL_FAILED", redact(error instanceof Error ? error.message : String(error)));
    }
    if (outcome.code === null) return failed("DSH_INSTALL_TIMEOUT", `npm install did not finish within ${deadlineMs} ms`);
    if (outcome.code !== 0) {
      const tail = redact(outcome.stderr.trim()).slice(-STDERR_TAIL_CHARS);
      return failed("DSH_INSTALL_FAILED", tail.length === 0 ? `npm install exited ${outcome.code}` : tail);
    }

    const packageDir = join(staging, "node_modules", DSH_PACKAGE);
    for (const name of ["lib/bin.js", ...NOTICES]) {
      if (!existsSync(join(packageDir, name))) return failed("DSH_INSTALL_INCOMPLETE", `${name} is missing from the installed package`);
    }
    for (const name of NOTICES) copyFileSync(join(packageDir, name), join(staging, name));

    const probed = await probeVersion(home, staging, join(packageDir, "lib", "bin.js"));
    if (!probed.ok) {
      rmSync(staging, { recursive: true, force: true });
      return probed;
    }

    const entries = stagingEntries(staging);
    const unexpected = entries.filter((name) => !STAGING_ALLOWLIST.includes(name));
    const missing = STAGING_ALLOWLIST.filter((name) => !entries.includes(name));
    if (unexpected.length > 0 || missing.length > 0) {
      return failed(
        "DSH_INSTALL_STAGING_POLLUTED",
        unexpected.length > 0 ? `unexpected ${unexpected.join(", ")}` : `missing ${missing.join(", ")}`,
      );
    }
    return { ok: true, staging };
  } catch (error) {
    return failed("DSH_INSTALL_FAILED", redact(error instanceof Error ? error.message : String(error)));
  }
}

/**
 * One supervised `--version` probe; the trimmed stdout must equal the pin exactly, as in the guard.
 * `probeHome` is the directory the child may write into; `home` is the managed home the probe
 * serves (the interface of record carries it for the caller's binding).
 */
export async function probeVersion(
  home: ManagedHome,
  probeHome: string,
  executable: string,
): Promise<{ readonly ok: true; readonly version: string } | InstallRefusal> {
  const child = launchTree(process.execPath, [executable, "--version"], {
    env: guardedEnv(probeHome),
    deadlineMs: VERSION_PROBE_TIMEOUT_MS,
  });
  const collected = await collectTree(child, { stdoutBytes: OUTPUT_LIMIT_BYTES, stderrBytes: STDERR_LIMIT_BYTES });
  const version = collected.stdout.trim();
  if (child.spawnError !== undefined) {
    return refuse("DSH_INSTALL_VERSION_MISMATCH", `the probe could not start: ${redact(child.spawnError.message)}`);
  }
  if (child.deadline.expired) return refuse("DSH_INSTALL_VERSION_MISMATCH", `the probe did not finish within ${VERSION_PROBE_TIMEOUT_MS} ms`);
  if (collected.exit.code !== 0) {
    const detail = collected.exit.signal !== null ? `signal ${collected.exit.signal}` : `exit ${String(collected.exit.code)}`;
    return refuse("DSH_INSTALL_VERSION_MISMATCH", `the probe ended with ${detail}`);
  }
  if (collected.stdoutOversized || collected.forced) {
    return refuse("DSH_INSTALL_VERSION_MISMATCH", "the probe output was not complete");
  }
  if (version !== DSH_PIN.version) {
    return refuse("DSH_INSTALL_VERSION_MISMATCH", `expected ${DSH_PIN.version}, found ${version.length === 0 ? "nothing" : version}`);
  }
  return { ok: true, version };
}
