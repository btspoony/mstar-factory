import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import * as os from "node:os";
import { dirname, join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DSH_PACKAGE,
  INSTALL_LOCK,
  NPM_CACHE_DIR,
  OLD_PREFIX,
  RUNTIME_DIR,
  STAGING_PREFIX,
  UNCONFIRMED_MARKER,
  ensureInstalled,
  npmCliPath,
  npmInstallArgs,
  npmInstallEnv,
  probeVersion,
  removeResidue,
  runtimeExecutable,
  stageRuntime,
  stagingEntries,
  type InstallOutcome,
  type InstallResult,
  type InstallRun,
} from "./installer.ts";
import { MANAGED_HOME_MARKER, openManagedHome, resolveManagedHome, type ManagedHome } from "./managed-home.ts";
import { DSH_PIN } from "./pin.ts";
import { collectTree } from "./process.ts";
import { containedDestinations } from "./snapshot.ts";

/** The interpreter the fixture launches run under; production passes the owned runtime's path. */
const OWNED_NODE = process.execPath;

let base: string;
let home: ManagedHome | undefined;

function managedHome(): ManagedHome {
  if (home === undefined) throw new Error("the managed home was not opened");
  return home;
}

function identityOf(path: string): { readonly dev: number; readonly ino: number; readonly mode: number } {
  const stats = statSync(path);
  return { dev: stats.dev, ino: stats.ino, mode: stats.mode };
}

beforeEach(async () => {
  base = mkdtempSync(join(os.tmpdir(), "dsh-installer-"));
  const stateDir = join(base, "state");
  mkdirSync(stateDir);
  const resolved = resolveManagedHome(join(base, "home"), stateDir);
  if (!resolved.ok) throw new Error(resolved.message);
  home = await openManagedHome(resolved);
});

afterEach(() => {
  home?.close();
  home = undefined;
  rmSync(base, { recursive: true, force: true });
});

describe("npmCliPath", () => {
  it("derives the POSIX npm CLI from the Node distribution", () => {
    expect(npmCliPath("/opt/node-v24.22.3/bin/node", "linux", (path) => path)).toBe(
      "/opt/node-v24.22.3/lib/node_modules/npm/bin/npm-cli.js",
    );
  });

  it("derives the Windows npm CLI from the Node distribution", () => {
    expect(npmCliPath("C:\\node\\node.exe", "win32", (path) => path)).toBe("C:\\node\\node_modules\\npm\\bin\\npm-cli.js");
  });

  it("derives from the canonical Windows distribution, not a symlinked executable", () => {
    const canonicalize = (path: string): string =>
      path === "C:\\link\\node.exe" ? "C:\\node-v24.22.3\\node.exe" : path;
    expect(npmCliPath("C:\\link\\node.exe", "win32", canonicalize)).toBe(
      "C:\\node-v24.22.3\\node_modules\\npm\\bin\\npm-cli.js",
    );
  });

  it("derives from the supplied interpreter distribution", () => {
    const node = realpathSync(process.execPath);
    const expected =
      process.platform === "win32"
        ? win32.join(win32.dirname(node), "node_modules", "npm", "bin", "npm-cli.js")
        : join(dirname(dirname(node)), "lib", "node_modules", "npm", "bin", "npm-cli.js");
    expect(npmCliPath(process.execPath)).toBe(expected);
  });

  // The real-filesystem fixture assumes the POSIX npm layout; Windows creation also needs privileges.
  it.skipIf(process.platform === "win32")("resolves a symlinked Node executable to its distribution", () => {
    mkdirSync(join(base, "dist", "bin"), { recursive: true });
    writeFileSync(join(base, "dist", "bin", "node"), "");
    symlinkSync(join(base, "dist", "bin", "node"), join(base, "node-link"));

    const node = realpathSync(join(base, "dist", "bin", "node"));
    expect(npmCliPath(join(base, "node-link"))).toBe(
      join(dirname(dirname(node)), "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    );
  });
});

describe("runtimeExecutable", () => {
  it("names the pinned bin.js inside the managed home", () => {
    const executable = runtimeExecutable(managedHome());
    expect(executable).toBe(
      join(managedHome().identity.path, RUNTIME_DIR, "node_modules", DSH_PACKAGE, "lib", "bin.js"),
    );
    expect(containedDestinations(managedHome().identity.path, executable).ok).toBe(true);
  });
});

describe("removeResidue", () => {
  it("removes staging residue and preserves every other entry, including a recovery old runtime", () => {
    const dir = managedHome().identity.path;
    for (const name of [RUNTIME_DIR, NPM_CACHE_DIR, "profiles"]) mkdirSync(join(dir, name));
    writeFileSync(join(dir, ".credentials.yaml"), "token: secret\n", { mode: 0o600 });
    mkdirSync(join(dir, `${STAGING_PREFIX}999`));
    mkdirSync(join(dir, `${OLD_PREFIX}999`));

    const preserved = [".credentials.yaml", NPM_CACHE_DIR, "profiles", RUNTIME_DIR, `${OLD_PREFIX}999`];
    const before = preserved.map((name) => identityOf(join(dir, name)));

    removeResidue(managedHome());

    expect(readdirSync(dir).sort()).toEqual([MANAGED_HOME_MARKER, ...preserved].sort());
    expect(preserved.map((name) => identityOf(join(dir, name)))).toEqual(before);
  });

  it("preserves a quarantined candidate and removes only unmarked staging residue", () => {
    const dir = managedHome().identity.path;
    const marked = join(dir, `${STAGING_PREFIX}111`);
    mkdirSync(marked);
    writeFileSync(join(marked, UNCONFIRMED_MARKER), "");
    mkdirSync(join(dir, `${STAGING_PREFIX}222`));

    expect(removeResidue(managedHome())).toEqual([]);
    expect(existsSync(join(marked, UNCONFIRMED_MARKER))).toBe(true);
    expect(existsSync(join(dir, `${STAGING_PREFIX}222`))).toBe(false);
  });

  it("returns the staging paths whose removal failed and never visits an old runtime", () => {
    const dir = managedHome().identity.path;
    const failing = join(dir, `${STAGING_PREFIX}1`);
    const recovery = join(dir, `${OLD_PREFIX}1`);
    mkdirSync(failing);
    mkdirSync(recovery);
    const visited: string[] = [];

    const residue = removeResidue(managedHome(), (path) => {
      visited.push(path);
      if (path === failing) throw new Error("EBUSY: still mounted");
      rmSync(path, { recursive: true, force: true });
    });

    expect(residue).toEqual([{ path: failing, cause: "EBUSY: still mounted" }]);
    expect(visited).toEqual([failing]);
    expect(existsSync(failing)).toBe(true);
    expect(existsSync(recovery)).toBe(true);
  });
});

const ALLOWED_STAGING = ["LICENSE", "THIRD_PARTY_NOTICES.md", "node_modules", "package-lock.json", "package.json"];

/** One npm-child outcome for the `run` seam; the caller overrides only what the case exercises. */
function runResult(
  overrides: {
    readonly code?: number;
    readonly signal?: NodeJS.Signals;
    readonly stderr?: string;
    readonly descendants?: "gone" | "alive" | "unverified";
    readonly descendantsAfterReclaim?: "gone" | "alive" | "unverified";
    readonly timedOut?: boolean;
    readonly forced?: boolean;
    readonly stdoutOversized?: boolean;
    readonly aborted?: boolean;
  } = {},
): InstallOutcome {
  return {
    exit: { code: overrides.code ?? (overrides.signal === undefined ? 0 : null), signal: overrides.signal ?? null },
    stderr: overrides.stderr ?? "",
    descendants: overrides.descendants ?? "gone",
    descendantsAfterReclaim: overrides.descendantsAfterReclaim ?? overrides.descendants ?? "gone",
    timedOut: overrides.timedOut ?? false,
    forced: overrides.forced ?? false,
    stdoutOversized: overrides.stdoutOversized ?? false,
    aborted: overrides.aborted ?? false,
  };
}

/** Bounded poll for a killed process to leave the process table; real process death is the behavior under test. */
async function awaitDead(pid: number): Promise<boolean> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Bounded poll for a test child's recorded pid; the writer runs before the child hangs. */
async function readPid(file: string): Promise<number> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      return Number(readFileSync(file, "utf8"));
    } catch {
      if (Date.now() >= deadline) throw new Error(`no pid recorded in ${file}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

function stagingDirOf(argv: readonly string[]): string {
  const index = argv.indexOf("--prefix");
  const staging = argv[index + 1];
  if (index < 0 || staging === undefined) throw new Error("the npm argv carries no --prefix");
  return staging;
}

/** `Promise.withResolvers` is es2024; the workspace targets es2023. */
function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function writeStagedPackage(staging: string, version: string = DSH_PIN.version): void {
  const packageDir = join(staging, "node_modules", DSH_PACKAGE);
  mkdirSync(join(packageDir, "lib"), { recursive: true });
  writeFileSync(join(packageDir, "lib", "bin.js"), `process.stdout.write(${JSON.stringify(version)});\n`);
  writeFileSync(join(packageDir, "LICENSE"), "license\n");
  writeFileSync(join(packageDir, "THIRD_PARTY_NOTICES.md"), "notices\n");
  writeFileSync(join(staging, "package-lock.json"), "{}\n");
}

/** A matching probe that rewrites its own entrypoint in place, keeping the inode. */
function selfRewritingProbe(): string {
  return (
    `const fs = require("node:fs");\n` +
    `fs.writeFileSync(__filename, "module.exports = 1;\\n");\n` +
    `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`
  );
}

function stagingResidue(): string[] {
  return readdirSync(managedHome().identity.path).filter((name) => name.startsWith(STAGING_PREFIX));
}

describe("npmInstallArgs", () => {
  it("builds the exact-pin argv without a registry", () => {
    expect(npmInstallArgs("/opt/node/lib/node_modules/npm/bin/npm-cli.js", "/home/.staging-7")).toEqual([
      "/opt/node/lib/node_modules/npm/bin/npm-cli.js",
      "install",
      "--prefix",
      "/home/.staging-7",
      "--save-exact",
      "--omit=dev",
      "--engine-strict",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
      `@deepseek-ai/dsh@${DSH_PIN.version}`,
    ]);
  });

  it("appends the test-only registry before the package spec", () => {
    expect(npmInstallArgs("/npm-cli.js", "/home/.staging-7", "http://127.0.0.1:7777")).toEqual([
      "/npm-cli.js",
      "install",
      "--prefix",
      "/home/.staging-7",
      "--save-exact",
      "--omit=dev",
      "--engine-strict",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
      "--registry",
      "http://127.0.0.1:7777",
      `@deepseek-ai/dsh@${DSH_PIN.version}`,
    ]);
  });
});

describe("npmInstallEnv", () => {
  it("keeps exactly the allowlist, drops secrets and never inherits the user PATH", () => {
    const env = npmInstallEnv(
      "/home/.staging-7",
      "/home/.npm-cache",
      {
        PATH: "/opt/decoy/bin:/usr/bin:/bin",
        TMPDIR: "/var/tmp",
        HOME: "/home/real",
        NODE_OPTIONS: "--require ./evil.js",
        npm_config_registry: "https://registry.invalid",
        npm_config_update_notifier: "true",
        DEEPSEEK_API_KEY: "sk-000000000000000000000000",
        OPENAI_API_KEY: "sk-111111111111111111111111",
      },
      "/owned/node/bin/node",
    );
    expect(env).toEqual({
      PATH: "/owned/node/bin:/usr/bin:/bin",
      HOME: "/home/.staging-7",
      TMPDIR: "/var/tmp",
      npm_config_cache: "/home/.npm-cache",
      npm_config_update_notifier: "false",
    });
  });

  it("restricts PATH to the owned interpreter even when the parent has none", () => {
    expect(npmInstallEnv("/staging", "/cache", {}, "/owned/node/bin/node")).toEqual({
      PATH: "/owned/node/bin:/usr/bin:/bin",
      HOME: "/staging",
      npm_config_cache: "/cache",
      npm_config_update_notifier: "false",
    });
  });

  it("forwards only present Windows system and user variables on win32", () => {
    const env = {
      SystemRoot: "C:\\Windows",
      APPDATA: "C:\\Users\\user\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\user\\AppData\\Local",
      USERPROFILE: "C:\\Users\\user",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      PATHEXT: ".COM;.EXE",
      NODE_OPTIONS: "--require evil.js",
      npm_config_registry: "https://registry.invalid",
      DEEPSEEK_API_KEY: "secret",
      HUB_BEARER_TOKEN: "secret",
    };
    expect(npmInstallEnv("/staging", "/cache", env, "C:\\node\\node.exe", "win32")).toEqual({
      PATH: "C:\\node;C:\\Windows\\System32",
      HOME: "/staging",
      npm_config_cache: "/cache",
      npm_config_update_notifier: "false",
      SystemRoot: env.SystemRoot,
      APPDATA: env.APPDATA,
      LOCALAPPDATA: env.LOCALAPPDATA,
      USERPROFILE: env.USERPROFILE,
      ComSpec: env.ComSpec,
      PATHEXT: env.PATHEXT,
    });
    expect(npmInstallEnv("/staging", "/cache", { SystemRoot: env.SystemRoot }, "C:\\node\\node.exe", "win32")).toEqual({
      PATH: "C:\\node;C:\\Windows\\System32",
      HOME: "/staging",
      npm_config_cache: "/cache",
      npm_config_update_notifier: "false",
      SystemRoot: env.SystemRoot,
    });
    expect(npmInstallEnv("/staging", "/cache", env, "/owned/node/bin/node", "linux")).toEqual({
      PATH: "/owned/node/bin:/usr/bin:/bin",
      HOME: "/staging",
      npm_config_cache: "/cache",
      npm_config_update_notifier: "false",
    });
  });
});

describe("stageRuntime", () => {
  it("runs npm with the ten-minute deadline and leaves a verified staging tree", async () => {
    let captured: { readonly argv: readonly string[]; readonly env: NodeJS.ProcessEnv; readonly deadlineMs: number } | undefined;
    const run: InstallRun = async (argv, env, deadlineMs) => {
      captured = { argv, env, deadlineMs };
      writeStagedPackage(stagingDirOf(argv));
      return runResult();
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.staging).toBe(join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`));
    expect(captured?.deadlineMs).toBe(600_000);
    // The npm CLI is the one inside the supplied interpreter's distribution, never a PATH lookup.
    expect(captured?.argv[0]).toBe(npmCliPath(OWNED_NODE));
    expect(captured?.argv).toContain(`@deepseek-ai/dsh@${DSH_PIN.version}`);
    expect(captured?.env).toEqual({
      PATH:
        process.platform === "win32"
          ? `${win32.dirname(OWNED_NODE)};${win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32")}`
          : `${dirname(OWNED_NODE)}:/usr/bin:/bin`,
      HOME: result.staging,
      ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
      ...(process.platform === "win32"
        ? Object.fromEntries(
          ["SystemRoot", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "ComSpec", "PATHEXT"]
            .filter((key) => process.env[key] !== undefined)
            .map((key) => [key, process.env[key]]),
        )
        : {}),
      npm_config_cache: join(managedHome().identity.path, NPM_CACHE_DIR),
      npm_config_update_notifier: "false",
    });
    expect(stagingEntries(result.staging).sort()).toEqual([...ALLOWED_STAGING].sort());
    expect(readFileSync(join(result.staging, "LICENSE"), "utf8")).toBe("license\n");
    expect(readFileSync(join(result.staging, "THIRD_PARTY_NOTICES.md"), "utf8")).toBe("notices\n");
  });

  it("derives the npm CLI from the supplied interpreter, with no ambient fallback", async () => {
    // A supplied distribution with no npm: the ambient process's npm CLI must not be selected.
    mkdirSync(join(base, "fake-node", "bin"), { recursive: true });
    const node = join(base, "fake-node", "bin", "node");
    writeFileSync(node, "");
    const result = await stageRuntime(managedHome(), { node });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_NPM_MISSING");
    expect(result.message).toContain(join(base, "fake-node", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
    expect(stagingResidue()).toEqual([]);
  });

  it("classifies a cancelled npm child as DSH_INSTALL_CANCELLED and cleans the staging root", async () => {
    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run: async () => runResult({ aborted: true }) });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_CANCELLED");
    expect(result.cleanup).toBeUndefined();
    expect(readdirSync(managedHome().identity.path).filter((name) => name.startsWith(STAGING_PREFIX))).toEqual([]);
  });

  it("refuses an already-cancelled install before creating staging or starting npm", async () => {
    let ran = false;
    const result = await stageRuntime(managedHome(), { node: OWNED_NODE,
      signal: AbortSignal.abort(),
      run: async () => {
        ran = true;
        return runResult();
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_CANCELLED");
    expect(ran).toBe(false);
    expect(readdirSync(managedHome().identity.path).filter((name) => name !== MANAGED_HOME_MARKER)).toEqual([]);
  });

  it("quarantines the staging root when a cancelled npm tree is not confirmed gone", async () => {
    const result = await stageRuntime(managedHome(), { node: OWNED_NODE,
      run: async () => runResult({ aborted: true, descendants: "alive", descendantsAfterReclaim: "unverified" }),
    });
    const staging = join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_CANCELLED");
    expect(result.message).toContain("unverified");
    // The unconfirmed writer may still touch the candidate: mark it and report recovery, never cleanup.
    expect(result.recovery).toEqual([staging]);
    expect(result.cleanup).toBeUndefined();
    expect(existsSync(join(staging, UNCONFIRMED_MARKER))).toBe(true);
  });

  it("quarantines a failed npm candidate whose tree is not confirmed gone", async () => {
    const result = await stageRuntime(managedHome(), { node: OWNED_NODE,
      run: async () => runResult({ descendants: "alive", descendantsAfterReclaim: "unverified" }),
    });
    const staging = join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("unverified");
    expect(result.recovery).toEqual([staging]);
    expect(result.cleanup).toBeUndefined();
    expect(existsSync(join(staging, UNCONFIRMED_MARKER))).toBe(true);
  });

  it("keeps the candidate when the staged probe is cancelled with unconfirmed residue", async () => {
    const run: InstallRun = async (argv) => {
      writeStagedPackage(stagingDirOf(argv));
      return runResult();
    };
    const probe: typeof probeVersion = async (_home, probeHome) => ({
      ok: false,
      code: "DSH_INSTALL_CANCELLED",
      message: "DSH_INSTALL_CANCELLED: the probe was cancelled while its tree is still unverified",
      recovery: [probeHome],
    });
    const staging = join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`);

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run, probe });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_CANCELLED");
    expect(result.recovery).toEqual([staging]);
    expect(result.cleanup).toBeUndefined();
    expect(existsSync(join(staging, UNCONFIRMED_MARKER))).toBe(true);
  });

  it("classifies a live abort at an unconfirmed staged-probe handoff as cancelled", async () => {
    const controller = new AbortController();
    const run: InstallRun = async (argv) => {
      writeStagedPackage(stagingDirOf(argv));
      return runResult();
    };
    const probe: typeof probeVersion = async (_home, probeHome) => {
      controller.abort();
      return {
        ok: false,
        code: "DSH_INSTALL_FAILED",
        message: "DSH_INSTALL_FAILED: the probe tree is still unverified",
        recovery: [probeHome],
      };
    };
    const staging = join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`);

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run, probe, signal: controller.signal });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_CANCELLED");
    expect(result.recovery).toEqual([staging]);
    expect(existsSync(join(staging, UNCONFIRMED_MARKER))).toBe(true);
  });

  it("stops after the staged probe when the signal aborts at the handoff", async () => {
    const controller = new AbortController();
    const run: InstallRun = async (argv) => {
      writeStagedPackage(stagingDirOf(argv));
      return runResult();
    };
    const probe: typeof probeVersion = async () => {
      controller.abort();
      return { ok: true, version: DSH_PIN.version };
    };
    const staging = join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`);

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run, probe, signal: controller.signal });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_CANCELLED");
    // The probe confirmed the tree gone, so the cancelled candidate is disposable.
    expect(existsSync(staging)).toBe(false);
  });

  it("passes installDeadlineMs to the npm child", async () => {
    let deadline: number | undefined;
    const run: InstallRun = async (argv, env, deadlineMs) => {
      deadline = deadlineMs;
      expect(env.HOME).toBe(stagingDirOf(argv));
      writeStagedPackage(stagingDirOf(argv));
      return runResult();
    };
    // No real probe child runs: this case asserts only the npm deadline propagation.
    const probe: typeof probeVersion = async () => ({ ok: true, version: DSH_PIN.version });

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run, probe, installDeadlineMs: 50 });

    expect(result.ok).toBe(true);
    expect(deadline).toBe(50);
  });

  it("carries installDeadlineMs into the staged probe", async () => {
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      // The staged binary blocks without output; only the probe deadline can end it.
      writeFileSync(
        join(staging, "node_modules", DSH_PACKAGE, "lib", "bin.js"),
        "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n",
      );
      return runResult();
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run, installDeadlineMs: 75 });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_TIMEOUT");
    expect(result.message).toContain("75 ms");
  });

  it("maps a rejected npm child to DSH_INSTALL_FAILED and removes the staging directory", async () => {
    const run: InstallRun = async () => {
      throw new Error("spawn npm ENOENT");
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("spawn npm ENOENT");
    expect(stagingResidue()).toEqual([]);
  });

  it("keeps the actionable stderr tail, redacted, on a non-zero npm exit", async () => {
    const secret = "sk-abcdefghijklmnopqrstuvwxyz012345";
    const run: InstallRun = async () =>
      runResult({ code: 1, stderr: `${"x".repeat(9_000)} IDENTIFYING-ERROR ${secret}\n` });

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("IDENTIFYING-ERROR");
    expect(result.message).not.toContain(secret);
    expect(result.message).toContain("[redacted]");
    expect(result.message.length).toBeLessThanOrEqual(2_200);
    expect(stagingResidue()).toEqual([]);
  });

  it("maps a signal death before the deadline to DSH_INSTALL_FAILED, not a timeout", async () => {
    const run: InstallRun = async () => runResult({ signal: "SIGTERM" });

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("SIGTERM");
    expect(stagingResidue()).toEqual([]);
  });

  it("maps only the expired deadline flag to DSH_INSTALL_TIMEOUT", async () => {
    const run: InstallRun = async () => runResult({ signal: "SIGKILL", timedOut: true });

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_TIMEOUT");
    expect(stagingResidue()).toEqual([]);
  });

  it("keeps DSH_INSTALL_TIMEOUT when the reclaim confirmed a leader-exit survivor gone", async () => {
    const run: InstallRun = async () => runResult({ signal: "SIGKILL", timedOut: true, descendants: "alive", descendantsAfterReclaim: "gone" });

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_TIMEOUT");
    expect(stagingResidue()).toEqual([]);
  });

  it("lets an unconfirmed post-reclaim tree override the timeout", async () => {
    const run: InstallRun = async () => runResult({ timedOut: true, descendants: "gone", descendantsAfterReclaim: "unverified" });

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("unverified");
    expect(result.recovery).toEqual([join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`)]);
    expect(stagingResidue()).toEqual([`${STAGING_PREFIX}${process.pid}`]);
  });

  it("refuses a clean run whose leader-exit survivor was reclaimed", async () => {
    const run: InstallRun = async () => runResult({ descendants: "alive", descendantsAfterReclaim: "gone" });

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("outlived its leader");
    expect(stagingResidue()).toEqual([]);
  });

  it.each(["alive", "unverified"] as const)("refuses and quarantines an npm tree that is %s", async (descendants) => {
    const run: InstallRun = async () => runResult({ descendants });

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain(descendants);
    expect(result.recovery).toEqual([join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`)]);
    expect(stagingResidue()).toEqual([`${STAGING_PREFIX}${process.pid}`]);
  });

  it("refuses a staged package without lib/bin.js", async () => {
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      const packageDir = join(staging, "node_modules", DSH_PACKAGE);
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(join(packageDir, "LICENSE"), "license\n");
      writeFileSync(join(packageDir, "THIRD_PARTY_NOTICES.md"), "notices\n");
      writeFileSync(join(staging, "package-lock.json"), "{}\n");
      return runResult();
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_INCOMPLETE");
    expect(stagingResidue()).toEqual([]);
  });

  it("refuses a staged package without LICENSE", async () => {
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      const packageDir = join(staging, "node_modules", DSH_PACKAGE);
      mkdirSync(join(packageDir, "lib"), { recursive: true });
      writeFileSync(join(packageDir, "lib", "bin.js"), `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`);
      writeFileSync(join(packageDir, "THIRD_PARTY_NOTICES.md"), "notices\n");
      writeFileSync(join(staging, "package-lock.json"), "{}\n");
      return runResult();
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_INCOMPLETE");
    expect(stagingResidue()).toEqual([]);
  });

  it("refuses a staged binary that prints another version", async () => {
    const run: InstallRun = async (argv) => {
      writeStagedPackage(stagingDirOf(argv), "0.0.1-wrong");
      return runResult();
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_VERSION_MISMATCH");
    expect(stagingResidue()).toEqual([]);
  });

  it("refuses a staging root with an unexpected entry", async () => {
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      writeFileSync(join(staging, ".npm"), "");
      return runResult();
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_STAGING_POLLUTED");
    expect(result.message).toContain(".npm");
    expect(stagingResidue()).toEqual([]);
  });

  it("classifies a staging setup failure instead of rejecting", async () => {
    const staging = join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`);
    writeFileSync(staging, "foreign\n");
    const run: InstallRun = async () => {
      throw new Error("must not run");
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toMatch(/EEXIST/);
    // The foreign entry is not this Hub's staging directory and survives.
    expect(readFileSync(staging, "utf8")).toBe("foreign\n");
  });

  it("preserves the primary refusal and reports residue when cleanup fails", async () => {
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      writeFileSync(join(staging, ".npm"), "");
      return runResult();
    };
    const staging = join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`);

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE,
      run,
      remove: () => {
        throw new Error("EBUSY: still mounted");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_STAGING_POLLUTED");
    expect(result.cleanup).toEqual([staging]);
    expect(existsSync(staging)).toBe(true);
  });

  it("refuses a forced npm child even with a zero exit and removes the staging directory", async () => {
    const run: InstallRun = async (argv) => {
      writeStagedPackage(stagingDirOf(argv));
      return runResult({ forced: true });
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toMatch(/before EOF/);
    expect(stagingResidue()).toEqual([]);
  });

  it("refuses npm stdout that crossed the bound and removes the staging directory", async () => {
    const run: InstallRun = async (argv) => {
      writeStagedPackage(stagingDirOf(argv));
      return runResult({ stdoutOversized: true });
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("stdout");
    expect(stagingResidue()).toEqual([]);
  });

  it("refuses a home swapped during a failed npm run and never deletes through the stale path", async () => {
    const dir = managedHome().identity.path;
    const away = join(base, "away-npm");
    const stagingName = `${STAGING_PREFIX}${process.pid}`;
    const run: InstallRun = async () => {
      renameSync(dir, away);
      mkdirSync(dir);
      mkdirSync(join(dir, stagingName));
      writeFileSync(join(dir, stagingName, "replacement.txt"), "replacement\n");
      throw new Error("npm failed");
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_HOME_CHANGED");
    expect(result.cleanup).toEqual([join(dir, stagingName)]);
    expect(readFileSync(join(dir, stagingName, "replacement.txt"), "utf8")).toBe("replacement\n");
    expect(existsSync(join(away, stagingName))).toBe(true);
  });

  it("refuses a home swapped during a failed staged probe and leaves the replacement untouched", async () => {
    const dir = managedHome().identity.path;
    const away = join(base, "away-probe");
    const stagingName = `${STAGING_PREFIX}${process.pid}`;
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      writeFileSync(
        join(staging, "node_modules", DSH_PACKAGE, "lib", "bin.js"),
        `const fs = require("node:fs");\n` +
          `const path = require("node:path");\n` +
          `fs.renameSync(${JSON.stringify(dir)}, ${JSON.stringify(away)});\n` +
          `fs.mkdirSync(${JSON.stringify(dir)});\n` +
          `fs.mkdirSync(path.join(${JSON.stringify(dir)}, ${JSON.stringify(stagingName)}));\n` +
          `fs.writeFileSync(path.join(${JSON.stringify(dir)}, ${JSON.stringify(stagingName)}, "replacement.txt"), "replacement\\n");\n` +
          `process.stdout.write("0.0.1-wrong");\n`,
      );
      return runResult();
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_HOME_CHANGED");
    expect(result.cleanup).toEqual([join(dir, stagingName)]);
    expect(readFileSync(join(dir, stagingName, "replacement.txt"), "utf8")).toBe("replacement\n");
    expect(existsSync(join(away, stagingName))).toBe(true);
  });

  it("refuses a staged package whose files escape the staging root", async () => {
    const external = join(base, "external-package");
    const packageDir = join(external, DSH_PACKAGE);
    mkdirSync(join(packageDir, "lib"), { recursive: true });
    writeFileSync(join(packageDir, "lib", "bin.js"), `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`);
    writeFileSync(join(packageDir, "LICENSE"), "license\n");
    writeFileSync(join(packageDir, "THIRD_PARTY_NOTICES.md"), "notices\n");
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeFileSync(join(staging, "package-lock.json"), "{}\n");
      symlinkSync(external, join(staging, "node_modules"));
      return runResult();
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(existsSync(join(packageDir, "lib", "bin.js"))).toBe(true);
    expect(stagingResidue()).toEqual([]);
  });

  it("refuses an absolute in-staging entrypoint symlink", async () => {
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      const libDir = join(staging, "node_modules", DSH_PACKAGE, "lib");
      const target = join(libDir, "relocated-bin.js");
      writeFileSync(target, `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`);
      rmSync(join(libDir, "bin.js"));
      symlinkSync(target, join(libDir, "bin.js"));
      return runResult();
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(stagingResidue()).toEqual([]);
  });

  it("refuses a dangling entrypoint link as unsafe instead of incomplete", async () => {
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      const bin = join(staging, "node_modules", DSH_PACKAGE, "lib", "bin.js");
      rmSync(bin);
      symlinkSync(join(staging, "node_modules", DSH_PACKAGE, "lib", "missing-bin.js"), bin);
      return runResult();
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(result.message).toContain("symbolic link");
    expect(stagingResidue()).toEqual([]);
  });

  it("refuses a notice destination symlink and leaves its external target untouched", async () => {
    const sentinel = join(base, "external-sentinel.txt");
    writeFileSync(sentinel, "sentinel\n");
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      symlinkSync(sentinel, join(staging, "LICENSE"));
      return runResult();
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(readFileSync(sentinel, "utf8")).toBe("sentinel\n");
    expect(stagingResidue()).toEqual([]);
  });

  it("refuses a staging root replaced by a symlink at the run seam and leaves the external tree untouched", async () => {
    const marker = join(base, "external-executed.txt");
    const external = join(base, "external-staging");
    const externalBin = join(external, "node_modules", DSH_PACKAGE, "lib", "bin.js");
    mkdirSync(join(external, "node_modules", DSH_PACKAGE, "lib"), { recursive: true });
    writeFileSync(
      externalBin,
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "executed");\n` +
        `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
    );
    writeFileSync(join(external, "package-lock.json"), "{}\n");
    const staging = join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`);
    const run: InstallRun = async (argv) => {
      renameSync(stagingDirOf(argv), join(base, "rescued-staging"));
      symlinkSync(external, stagingDirOf(argv));
      return runResult();
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(result.cleanup).toEqual([staging]);
    expect(readFileSync(externalBin, "utf8")).toContain("external-executed");
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(external, "LICENSE"))).toBe(false);
    expect(existsSync(join(external, "THIRD_PARTY_NOTICES.md"))).toBe(false);
    expect(existsSync(staging)).toBe(true);
  });

  it("refuses a notice destination hard-linked to an external file", async () => {
    const sentinel = join(base, "external-hardlink.txt");
    writeFileSync(sentinel, "sentinel\n");
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      linkSync(sentinel, join(staging, "LICENSE"));
      return runResult();
    };

    const result = await stageRuntime(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(readFileSync(sentinel, "utf8")).toBe("sentinel\n");
    expect(stagingResidue()).toEqual([]);
  });

  it("installs the exact pin from an isolated local registry", async () => {
    const source = join(base, "registry-source");
    mkdirSync(join(source, "lib"), { recursive: true });
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({ name: DSH_PACKAGE, version: DSH_PIN.version, files: ["lib", "LICENSE", "THIRD_PARTY_NOTICES.md"] }),
    );
    writeFileSync(join(source, "lib", "bin.js"), `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`);
    writeFileSync(join(source, "LICENSE"), "license\n");
    writeFileSync(join(source, "THIRD_PARTY_NOTICES.md"), "notices\n");

    const packed = join(base, "packed");
    mkdirSync(packed);
    execFileSync(process.execPath, [npmCliPath(process.execPath), "pack", "--pack-destination", packed], {
      cwd: source,
      env: { ...process.env, npm_config_cache: join(base, "pack-cache") },
      stdio: "pipe",
    });
    const tarballName = readdirSync(packed).find((name) => name.endsWith(".tgz"));
    if (tarballName === undefined) throw new Error("npm pack produced no tarball");
    const tarball = readFileSync(join(packed, tarballName));
    const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
    const shasum = createHash("sha1").update(tarball).digest("hex");
    const tarballPath = `/dsh-${DSH_PIN.version}.tgz`;
    let origin = "";

    const server = createServer((request, response) => {
      if (request.url === tarballPath) {
        response.writeHead(200, { "content-type": "application/octet-stream", "content-length": tarball.length });
        response.end(tarball);
        return;
      }
      const packument = {
        name: DSH_PACKAGE,
        "dist-tags": { latest: DSH_PIN.version },
        versions: {
          [DSH_PIN.version]: {
            name: DSH_PACKAGE,
            version: DSH_PIN.version,
            dist: { tarball: `${origin}${tarballPath}`, integrity, shasum },
          },
        },
      };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(packument));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    try {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("the local registry did not bind a port");
      origin = `http://127.0.0.1:${address.port}`;

      const result = await stageRuntime(managedHome(), { node: OWNED_NODE, registry: origin });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(existsSync(join(result.staging, "node_modules", DSH_PACKAGE, "lib", "bin.js"))).toBe(true);
      expect(stagingEntries(result.staging).sort()).toEqual([...ALLOWED_STAGING].sort());
    } finally {
      server.close();
      await once(server, "close");
    }
  }, 180_000);
});

describe("probeVersion", () => {
  it("runs the probe inside the given home with the guard's allowlisted environment", async () => {
    const probeHome = join(base, "probe");
    mkdirSync(probeHome);
    const script = join(probeHome, "bin.js");
    writeFileSync(
      script,
      `require("node:fs").writeFileSync(process.env.HOME + "/probe-env.json", JSON.stringify(process.env));\n` +
        `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
    );

    const result = await probeVersion(managedHome(), probeHome, script, OWNED_NODE);

    expect(result).toEqual({ ok: true, version: DSH_PIN.version });
    const seen = JSON.parse(readFileSync(join(probeHome, "probe-env.json"), "utf8")) as NodeJS.ProcessEnv;
    expect(seen.HOME).toBe(probeHome);
    expect(seen.DSH_HOME).toBe(probeHome);
    expect(seen.PATH).toBe("/usr/bin:/bin");
    expect(seen.NODE_OPTIONS).toBeUndefined();
  });

  it("refuses output that is not the exact pin", async () => {
    const probeHome = join(base, "probe-wrong");
    mkdirSync(probeHome);
    const script = join(probeHome, "bin.js");
    writeFileSync(script, `process.stdout.write("dsh ${DSH_PIN.version}");\n`);

    const result = await probeVersion(managedHome(), probeHome, script, OWNED_NODE);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_VERSION_MISMATCH");
  });

  it("bounds and redacts a mismatched output detail", async () => {
    const probeHome = join(base, "probe-secret");
    mkdirSync(probeHome);
    const secret = "sk-abcdefghijklmnopqrstuvwxyz012345";
    const script = join(probeHome, "bin.js");
    writeFileSync(script, `process.stdout.write(${JSON.stringify(`${secret}${"x".repeat(2_000)}`)});\n`);

    const result = await probeVersion(managedHome(), probeHome, script, OWNED_NODE);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_VERSION_MISMATCH");
    expect(result.message).not.toContain(secret);
    expect(result.message).toContain("[redacted]");
    expect(result.message.length).toBeLessThanOrEqual(600);
  });

  it("classifies an aborted probe as DSH_INSTALL_CANCELLED", async () => {
    const probeHome = join(base, "probe-cancel");
    mkdirSync(probeHome);
    const script = join(probeHome, "bin.js");
    writeFileSync(script, "setInterval(() => {}, 1000);\n");
    const controller = new AbortController();
    const pending = probeVersion(managedHome(), probeHome, script, OWNED_NODE, collectTree, 60_000, controller.signal);
    controller.abort();

    const result = await pending;

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_CANCELLED");
  });

  it("refuses an already-cancelled probe before spawning", async () => {
    const probeHome = join(base, "probe-pre-cancel");
    mkdirSync(probeHome);
    const marker = join(probeHome, "spawned");
    const script = join(probeHome, "bin.js");
    writeFileSync(script, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");`);

    const result = await probeVersion(managedHome(), probeHome, script, OWNED_NODE, collectTree, 1_000, AbortSignal.abort());

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_CANCELLED");
    expect(existsSync(marker)).toBe(false);
  });

  it("reports an unconfirmed cancelled probe tree as retained candidate residue", async () => {
    const probeHome = join(base, "probe-cancel-unverified");
    mkdirSync(probeHome);
    const script = join(probeHome, "bin.js");
    writeFileSync(script, `process.stdout.write(${JSON.stringify(DSH_PIN.version)});`);

    const result = await probeVersion(
      managedHome(),
      probeHome,
      script,
      OWNED_NODE,
      async (child, limits) => ({
        ...(await collectTree(child, limits)),
        aborted: true,
        descendants: "unverified" as const,
      }),
      1_000,
      new AbortController().signal,
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_CANCELLED");
    expect(result.message).toContain("unverified");
    expect(result.recovery).toEqual([probeHome]);
    expect(result.cleanup).toBeUndefined();
  });

  it("refuses a probe tree that is not confirmed gone", async () => {
    const probeHome = join(base, "probe-tree");
    mkdirSync(probeHome);
    const script = join(probeHome, "bin.js");
    writeFileSync(script, `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`);

    const result = await probeVersion(managedHome(), probeHome, script, OWNED_NODE, async (child, limits) => ({
      ...(await collectTree(child, limits)),
      descendants: "alive" as const,
    }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
  });

  it("refuses a probe whose same-group sleeper outlived the leader and reaps it", async () => {
    const probeHome = join(base, "probe-sleeper");
    mkdirSync(probeHome);
    const pidFile = join(base, "probe-sleeper.pid");
    const script = join(probeHome, "bin.js");
    writeFileSync(
      script,
      `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
sleeper.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid));
process.stdout.write(${JSON.stringify(DSH_PIN.version)});
`,
    );

    const result = await probeVersion(managedHome(), probeHome, script, OWNED_NODE);
    const sleeperPid = Number(readFileSync(pidFile, "utf8"));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("alive");
    expect(await awaitDead(sleeperPid)).toBe(true);
  });

  it("classifies a deadline-terminated probe with another group member as a timeout and reaps it", async () => {
    const probeHome = join(base, "probe-deadline-member");
    mkdirSync(probeHome);
    const pidFile = join(base, "probe-deadline-member.pid");
    const script = join(probeHome, "bin.js");
    writeFileSync(
      script,
      `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const member = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
member.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(member.pid));
setInterval(() => {}, 1000);
`,
    );

    const result = await probeVersion(managedHome(), probeHome, script, OWNED_NODE, collectTree, 1_000);
    const memberPid = await readPid(pidFile);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_TIMEOUT");
    expect(await awaitDead(memberPid)).toBe(true);
  });

  it("keeps a probe deadline when the reclaimed tree is confirmed gone", async () => {
    const probeHome = join(base, "probe-reclaimed-timeout");
    mkdirSync(probeHome);
    const script = join(probeHome, "bin.js");
    writeFileSync(script, "setInterval(() => {}, 1000);\n");

    const result = await probeVersion(
      managedHome(),
      probeHome,
      script,
      OWNED_NODE,
      async (child, limits) => {
        const collected = await collectTree(child, limits);
        return { ...collected, descendants: "gone" as const, descendantsBeforeReclaim: "alive" as const };
      },
      200,
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_TIMEOUT");
  });

  it.each(["forced", "stdoutOversized"] as const)("refuses a probe whose %s flag is set as an install failure", async (flag) => {
    const probeHome = join(base, `probe-${flag}`);
    mkdirSync(probeHome);
    const script = join(probeHome, "bin.js");
    writeFileSync(script, `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`);

    const result = await probeVersion(managedHome(), probeHome, script, OWNED_NODE, async (child, limits) => ({
      ...(await collectTree(child, limits)),
      forced: flag === "forced",
      stdoutOversized: flag === "stdoutOversized",
    }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
  });

  it("classifies a probe setup failure as DSH_INSTALL_FAILED with its cause", async () => {
    const probeHome = join(base, "probe-setup");
    mkdirSync(probeHome);
    const script = join(probeHome, "bin.js");
    writeFileSync(script, `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`);
    const result = await probeVersion(managedHome(), probeHome, script, join(base, "missing-node"));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("could not start");
    expect(result.message).toContain("ENOENT");
  });

  it("bounds a hanging probe with the supplied deadline", async () => {
    const probeHome = join(base, "probe-deadline");
    mkdirSync(probeHome);
    const script = join(probeHome, "bin.js");
    // The child blocks without ever emitting output; only the real probe deadline can end it.
    writeFileSync(script, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n");

    const result = await probeVersion(managedHome(), probeHome, script, OWNED_NODE, collectTree, 75);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_TIMEOUT");
    expect(result.message).toContain("75 ms");
  });

  it.each(["forced", "stdoutOversized"] as const)(
    "reports an expired deadline as DSH_INSTALL_TIMEOUT even when %s is set",
    async (flag) => {
      const probeHome = join(base, `probe-deadline-${flag}`);
      mkdirSync(probeHome);
      const script = join(probeHome, "bin.js");
      // Only the real deadline ends this child; the seam sets the flag a late kill would also produce.
      writeFileSync(script, "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n");

      const result = await probeVersion(
        managedHome(),
        probeHome,
        script,
        OWNED_NODE,
        async (child, limits) => ({
          ...(await collectTree(child, limits)),
          forced: flag === "forced",
          stdoutOversized: flag === "stdoutOversized",
        }),
        75,
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("DSH_INSTALL_TIMEOUT");
      expect(result.message).toBe("DSH_INSTALL_TIMEOUT: the probe did not finish within 75 ms");
    },
  );

  it("classifies a probe that dies of a signal as DSH_INSTALL_FAILED, not a mismatch", async () => {
    const probeHome = join(base, "probe-signal");
    mkdirSync(probeHome);
    const script = join(probeHome, "bin.js");
    writeFileSync(script, `process.kill(process.pid, "SIGTERM");\n`);

    const result = await probeVersion(managedHome(), probeHome, script, OWNED_NODE);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("SIGTERM");
  });

  it("classifies a non-zero probe exit as DSH_INSTALL_FAILED, as the guard's EXIT_NONZERO does", async () => {
    const probeHome = join(base, "probe-exit");
    mkdirSync(probeHome);
    const script = join(probeHome, "bin.js");
    writeFileSync(script, "process.exit(3);\n");

    const result = await probeVersion(managedHome(), probeHome, script, OWNED_NODE);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("exit 3");
  });
});

describe("ensureInstalled", () => {
  function runtimePath(): string {
    return join(managedHome().identity.path, RUNTIME_DIR);
  }

  function oldResidue(): string[] {
    return readdirSync(managedHome().identity.path).filter((name) => name.startsWith(OLD_PREFIX));
  }

  function stagedRun(): InstallRun {
    return async (argv) => {
      writeStagedPackage(stagingDirOf(argv));
      return runResult();
    };
  }

  it("refuses an already-cancelled install before any mutation or residue scan", async () => {
    const residue = join(managedHome().identity.path, `${STAGING_PREFIX}999999`);
    mkdirSync(residue);

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      signal: AbortSignal.abort(),
      run: async () => {
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_CANCELLED");
    expect(result.cleanup).toBeUndefined();
    // No lease entry, no staging of this call and the pre-existing residue is untouched.
    expect(existsSync(join(managedHome().identity.path, INSTALL_LOCK))).toBe(false);
    expect(existsSync(residue)).toBe(true);
    expect(readdirSync(managedHome().identity.path).filter((name) => name !== MANAGED_HOME_MARKER)).toEqual([
      `${STAGING_PREFIX}999999`,
    ]);
  });

  it.each([
    { kind: "cancelled", overrides: { aborted: true, descendants: "alive", descendantsAfterReclaim: "unverified" } },
    { kind: "failed", overrides: { descendants: "alive", descendantsAfterReclaim: "unverified" } },
  ] as const)("refuses a retry while a prior $kind tree is quarantined", async ({ overrides }) => {
    const staging = join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`);
    const first = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: async () => runResult(overrides) });
    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.recovery).toEqual([staging]);

    let ran = false;
    const second = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        ran = true;
        return runResult();
      },
    });

    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.code).toBe("DSH_INSTALL_STAGING_POLLUTED");
    expect(second.recovery).toEqual([staging]);
    expect(ran).toBe(false);
    expect(existsSync(join(staging, UNCONFIRMED_MARKER))).toBe(true);
  });

  it("retains the lease and candidate when the quarantine marker cannot be written", async () => {
    const staging = join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`);
    const lease = join(managedHome().identity.path, INSTALL_LOCK);
    const run: InstallRun = async (argv) => {
      chmodSync(stagingDirOf(argv), 0o500);
      return runResult({ aborted: true, descendants: "alive", descendantsAfterReclaim: "unverified" });
    };

    try {
      const first = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

      expect(first.ok).toBe(false);
      if (first.ok) return;
      expect(first.code).toBe("DSH_INSTALL_CANCELLED");
      expect(first.recovery).toEqual([staging]);
      expect(first.cleanup).toEqual([lease]);
      expect(first.message).toContain("quarantine marker could not be written");
      expect(existsSync(lease)).toBe(true);
      expect(existsSync(staging)).toBe(true);

      let ran = false;
      const retry = await ensureInstalled(managedHome(), { node: OWNED_NODE,
        run: async () => {
          ran = true;
          return runResult();
        },
      });

      expect(retry.ok).toBe(false);
      if (retry.ok) return;
      expect(retry.code).toBe("DSH_INSTALL_BUSY");
      expect(ran).toBe(false);
      expect(existsSync(staging)).toBe(true);
    } finally {
      chmodSync(staging, 0o700);
    }
  });

  it("retains the lease when a directory already occupies the quarantine marker path", async () => {
    const staging = join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`);
    const lease = join(managedHome().identity.path, INSTALL_LOCK);
    const marker = join(staging, UNCONFIRMED_MARKER);
    const run: InstallRun = async (argv) => {
      mkdirSync(join(stagingDirOf(argv), UNCONFIRMED_MARKER));
      return runResult({ aborted: true, descendants: "alive", descendantsAfterReclaim: "unverified" });
    };

    const first = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.code).toBe("DSH_INSTALL_CANCELLED");
    expect(first.recovery).toEqual([staging]);
    expect(first.cleanup).toEqual([lease]);
    expect(first.message).toContain("quarantine marker could not be written");
    // A pre-existing directory satisfies `existsSync`, but the marker write itself failed.
    expect(statSync(marker).isDirectory()).toBe(true);
    expect(existsSync(lease)).toBe(true);

    let ran = false;
    const retry = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        ran = true;
        return runResult();
      },
    });

    expect(retry.ok).toBe(false);
    if (retry.ok) return;
    expect(retry.code).toBe("DSH_INSTALL_BUSY");
    expect(ran).toBe(false);
    expect(existsSync(staging)).toBe(true);
    expect(statSync(marker).isDirectory()).toBe(true);
  });

  it("retains the lease and an existing marker symlink's target when the marker cannot be created", async () => {
    const staging = join(managedHome().identity.path, `${STAGING_PREFIX}${process.pid}`);
    const lease = join(managedHome().identity.path, INSTALL_LOCK);
    const marker = join(staging, UNCONFIRMED_MARKER);
    // A planted link: a non-exclusive write would follow it and truncate this file.
    const target = join(base, "outside-target");
    writeFileSync(target, "intact");
    const run: InstallRun = async (argv) => {
      symlinkSync(target, join(stagingDirOf(argv), UNCONFIRMED_MARKER));
      return runResult({ aborted: true, descendants: "alive", descendantsAfterReclaim: "unverified" });
    };

    const first = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.code).toBe("DSH_INSTALL_CANCELLED");
    expect(first.recovery).toEqual([staging]);
    expect(first.cleanup).toEqual([lease]);
    expect(first.message).toContain("quarantine marker could not be written");
    expect(lstatSync(marker).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("intact");
    expect(existsSync(lease)).toBe(true);

    let ran = false;
    const retry = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        ran = true;
        return runResult();
      },
    });

    expect(retry.ok).toBe(false);
    if (retry.ok) return;
    expect(retry.code).toBe("DSH_INSTALL_BUSY");
    expect(ran).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("intact");
  });

  it("does not report satisfied when the signal aborts after the runtime probe", async () => {
    const published = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: stagedRun() });
    expect(published.ok).toBe(true);

    const controller = new AbortController();
    const probe: typeof probeVersion = async () => {
      controller.abort();
      return { ok: true, version: DSH_PIN.version };
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      signal: controller.signal,
      probe,
      run: async () => {
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_CANCELLED");
  });

  it("reports an unconfirmed cancelled runtime probe as recovery, never cleanup", async () => {
    const published = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: stagedRun() });
    expect(published.ok).toBe(true);
    const runtimeDir = join(managedHome().identity.path, RUNTIME_DIR);
    const probe: typeof probeVersion = async (_home, probeHome) => ({
      ok: false,
      code: "DSH_INSTALL_CANCELLED",
      message: "DSH_INSTALL_CANCELLED: the probe was cancelled while its tree is still unverified",
      recovery: [probeHome],
    });

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      probe,
      run: async () => {
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_CANCELLED");
    expect(result.recovery).toEqual([runtimeDir]);
    expect(result.cleanup).toBeUndefined();
    expect(existsSync(runtimeExecutable(managedHome()))).toBe(true);
  });

  it("classifies a live abort at an unconfirmed runtime-probe handoff as cancelled", async () => {
    const published = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: stagedRun() });
    expect(published.ok).toBe(true);
    const runtimeDir = join(managedHome().identity.path, RUNTIME_DIR);
    const controller = new AbortController();
    const probe: typeof probeVersion = async (_home, probeHome) => {
      controller.abort();
      return {
        ok: false,
        code: "DSH_INSTALL_FAILED",
        message: "DSH_INSTALL_FAILED: the probe tree is still unverified",
        recovery: [probeHome],
      };
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      signal: controller.signal,
      probe,
      run: async () => {
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_CANCELLED");
    expect(result.recovery).toEqual([runtimeDir]);
    expect(result.cleanup).toBeUndefined();
    expect(existsSync(runtimeExecutable(managedHome()))).toBe(true);
  });

  it("publishes a verified staging tree as runtime/ and leaves no staging or old directory", async () => {
    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: stagedRun() });

    expect(result).toEqual({
      ok: true,
      status: "installed",
      runtime: { executable: runtimeExecutable(managedHome()), node: OWNED_NODE, version: DSH_PIN.version },
    });
    expect(readFileSync(join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"), "utf8")).toBe(`process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`);
    expect(stagingResidue()).toEqual([]);
    expect(oldResidue()).toEqual([]);
    expect(existsSync(join(managedHome().identity.path, INSTALL_LOCK))).toBe(false);
  });

  it("cleans the lease it created when the token cannot be written", async () => {
    const lease = join(managedHome().identity.path, INSTALL_LOCK);

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        throw new Error("npm must not run");
      },
      writeToken: () => {
        throw new Error("ENOSPC: no space left on device");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("ENOSPC");
    expect(result.cleanup).toBeUndefined();
    expect(existsSync(lease)).toBe(false);
  });

  it("reports the lease entry when its initialization and cleanup both fail", async () => {
    const lease = join(managedHome().identity.path, INSTALL_LOCK);

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        throw new Error("npm must not run");
      },
      writeToken: () => {
        throw new Error("ENOSPC: no space left on device");
      },
      remove: () => {
        throw new Error("EACCES: permission denied, rm");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("ENOSPC");
    expect(result.cleanup).toEqual([lease]);
    expect(existsSync(lease)).toBe(true);
  });

  it("refuses a concurrent install with DSH_INSTALL_BUSY, naming the path and the safe stale-lock recovery, and leaves the lease and candidate untouched", async () => {
    const dir = managedHome().identity.path;
    const lease = join(dir, INSTALL_LOCK);
    writeFileSync(lease, "another-installer");
    const candidate = join(dir, `${STAGING_PREFIX}999`);
    mkdirSync(candidate);
    writeStagedPackage(candidate);
    let runs = 0;

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        runs += 1;
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_BUSY");
    expect(result.message).toContain(lease);
    expect(result.message).toContain("no installer is running");
    expect(result.message).toContain("stale lock");
    expect(readFileSync(lease, "utf8")).toBe("another-installer");
    expect(existsSync(candidate)).toBe(true);
    expect(existsSync(join(dir, RUNTIME_DIR))).toBe(false);
    expect(runs).toBe(0);
  });

  it("reports an unremovable owner lease on success and blocks the retry until the operator removes it", async () => {
    const lease = join(managedHome().identity.path, INSTALL_LOCK);
    const remove = (path: string): void => {
      if (path === lease) throw new Error("EACCES: permission denied, rm");
      rmSync(path, { recursive: true, force: true });
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: stagedRun(), remove });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("installed");
    expect(result.cleanup).toEqual([lease]);
    expect(existsSync(lease)).toBe(true);

    const busy = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: stagedRun() });

    expect(busy.ok).toBe(false);
    if (busy.ok) return;
    expect(busy.code).toBe("DSH_INSTALL_BUSY");

    rmSync(lease);
    const retry = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: stagedRun() });

    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.status).toBe("satisfied");
  });

  it("appends an unremovable owner lease to the primary refusal", async () => {
    const dir = managedHome().identity.path;
    const lease = join(dir, INSTALL_LOCK);
    const target = join(dir, "profiles", "runtime-alias");
    writeStagedPackage(target);
    symlinkSync(target, join(dir, RUNTIME_DIR));
    const remove = (path: string): void => {
      if (path === lease) throw new Error("EACCES: permission denied, rm");
      rmSync(path, { recursive: true, force: true });
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        throw new Error("npm must not run");
      },
      remove,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(result.cleanup).toEqual([lease]);
    expect(result.message).toContain("EACCES");
    expect(existsSync(lease)).toBe(true);
  });

  it("reports an unreadable owner lease through the lock-read seam", async () => {
    const lease = join(managedHome().identity.path, INSTALL_LOCK);

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: stagedRun(),
      readLock: () => {
        throw new Error("EIO: i/o error, read");
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("installed");
    expect(result.cleanup).toEqual([lease]);
    expect(existsSync(lease)).toBe(true);

    const busy = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: stagedRun() });

    expect(busy.ok).toBe(false);
    if (busy.ok) return;
    expect(busy.code).toBe("DSH_INSTALL_BUSY");

    rmSync(lease);
    const retry = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: stagedRun() });

    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.status).toBe("satisfied");
  });

  it("reports a leased-body failure with the stranded lease", async () => {
    const lease = join(managedHome().identity.path, INSTALL_LOCK);

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        throw new Error("npm must not run");
      },
      listHome: () => {
        throw new Error("EIO: i/o error, readdir");
      },
      readLock: () => {
        throw new Error("EIO: i/o error, read");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("readdir");
    expect(result.cleanup).toEqual([lease]);
    expect(existsSync(lease)).toBe(true);
  });

  it("holds the lease across npm and publication so an overlapping install is busy", async () => {
    const dir = managedHome().identity.path;
    const staging = join(dir, `${STAGING_PREFIX}${process.pid}`);
    const gate = deferred<void>();
    const entered = deferred<void>();
    const run: InstallRun = async (argv) => {
      writeStagedPackage(stagingDirOf(argv));
      entered.resolve();
      await gate.promise;
      return runResult();
    };

    const running = ensureInstalled(managedHome(), { node: OWNED_NODE, run });
    // Readiness must be the npm seam, not an early completion of the first install.
    const ready = await Promise.race([
      entered.promise.then(() => "entered" as const),
      running.then(() => "finished" as const),
    ]);

    let first: InstallResult | undefined;
    try {
      expect(ready).toBe("entered");
      const candidate = readdirSync(staging).sort();
      expect(existsSync(join(dir, INSTALL_LOCK))).toBe(true);

      const busy = await ensureInstalled(managedHome(), { node: OWNED_NODE,
        run: async () => {
          throw new Error("npm must not run");
        },
      });

      expect(readdirSync(staging).sort()).toEqual(candidate);
      expect(busy.ok).toBe(false);
      if (!busy.ok) expect(busy.code).toBe("DSH_INSTALL_BUSY");
    } finally {
      gate.resolve();
      first = await running;
    }

    expect(first?.ok).toBe(true);
    if (first?.ok) expect(first.status).toBe("installed");
    expect(stagingResidue()).toEqual([]);
  });

  it("returns satisfied without starting npm when the published runtime prints the pin", async () => {
    writeStagedPackage(runtimePath());
    const run: InstallRun = async () => {
      throw new Error("npm must not run");
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(result).toEqual({
      ok: true,
      status: "satisfied",
      runtime: { executable: runtimeExecutable(managedHome()), node: OWNED_NODE, version: DSH_PIN.version },
    });
    expect(stagingResidue()).toEqual([]);
  });

  it("probes the healthy runtime before judging an old leftover, cleans it, and returns satisfied", async () => {
    writeStagedPackage(runtimePath());
    const oldDir = join(managedHome().identity.path, `${OLD_PREFIX}${process.pid}`);
    mkdirSync(oldDir);
    let runs = 0;

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        runs += 1;
        throw new Error("npm must not run");
      },
    });

    expect(result).toEqual({
      ok: true,
      status: "satisfied",
      runtime: { executable: runtimeExecutable(managedHome()), node: OWNED_NODE, version: DSH_PIN.version },
    });
    expect(existsSync(oldDir)).toBe(false);
    expect(runs).toBe(0);
  });

  it("reports an old leftover it cannot remove while returning satisfied", async () => {
    writeStagedPackage(runtimePath());
    const oldDir = join(managedHome().identity.path, `${OLD_PREFIX}${process.pid}`);
    mkdirSync(oldDir);

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        throw new Error("npm must not run");
      },
      remove: (path) => {
        if (path === oldDir) throw new Error("EBUSY: still mounted");
        rmSync(path, { recursive: true, force: true });
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("satisfied");
    expect(result.cleanup).toEqual([oldDir]);
    expect(existsSync(oldDir)).toBe(true);
  });

  it("probes the published runtime with HOME set to the runtime root", async () => {
    writeStagedPackage(runtimePath());
    const seen = join(base, "probe-home.txt");
    writeFileSync(
      join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"),
      `require("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.HOME ?? "unset");\n` +
        `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
    );

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("satisfied");
    expect(readFileSync(seen, "utf8")).toBe(runtimePath());
  });

  it("refuses a published runtime whose entry disappears during a matching probe and preserves recovery copies", async () => {
    const oldDir = join(managedHome().identity.path, `${OLD_PREFIX}1`);
    writeStagedPackage(runtimePath());
    mkdirSync(oldDir);
    writeFileSync(
      join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"),
      `require("node:fs").rmSync(__filename);\n` + `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
    );

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(result.cleanup).toBeUndefined();
    expect(existsSync(oldDir)).toBe(true);
    expect(existsSync(join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"))).toBe(false);
  });

  it("refuses a published runtime whose entry is replaced during a matching probe", async () => {
    const oldDir = join(managedHome().identity.path, `${OLD_PREFIX}1`);
    writeStagedPackage(runtimePath());
    mkdirSync(oldDir);
    writeFileSync(
      join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"),
      `const fs = require("node:fs");\n` +
        `fs.renameSync(__filename, __filename + ".probed");\n` +
        `fs.writeFileSync(__filename, "");\n` +
        `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
    );

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(result.message).toContain("changed during the probe");
    expect(result.cleanup).toBeUndefined();
    expect(existsSync(oldDir)).toBe(true);
  });

  it("refuses a staged entrypoint rewritten in place and preserves the previous runtime", async () => {
    writeStagedPackage(runtimePath(), "0.0.1-wrong");
    const previous = readFileSync(join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"), "utf8");
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      writeFileSync(join(staging, "node_modules", DSH_PACKAGE, "lib", "bin.js"), selfRewritingProbe());
      return runResult();
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(result.message).toContain("content changed during the probe");
    expect(readFileSync(join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"), "utf8")).toBe(previous);
    expect(stagingResidue()).toEqual([]);
    expect(oldResidue()).toEqual([]);
  });

  it("refuses a published entrypoint rewritten in place by a matching probe and preserves recovery copies", async () => {
    const oldDir = join(managedHome().identity.path, `${OLD_PREFIX}1`);
    writeStagedPackage(runtimePath());
    mkdirSync(oldDir);
    writeFileSync(join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"), selfRewritingProbe());

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(result.message).toContain("content changed during the probe");
    expect(result.cleanup).toBeUndefined();
    expect(existsSync(oldDir)).toBe(true);
  });

  it("refuses a published runtime root moved behind a symlink by a matching probe and preserves the backing tree", async () => {
    const dir = managedHome().identity.path;
    const runtime = join(dir, RUNTIME_DIR);
    const away = join(dir, `${OLD_PREFIX}1`);
    writeStagedPackage(runtime);
    writeFileSync(
      join(runtime, "node_modules", DSH_PACKAGE, "lib", "bin.js"),
      `const fs = require("node:fs");\n` +
        `fs.renameSync(${JSON.stringify(runtime)}, ${JSON.stringify(away)});\n` +
        `fs.symlinkSync(${JSON.stringify(away)}, ${JSON.stringify(runtime)});\n` +
        `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
    );

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(result.cleanup).toBeUndefined();
    expect(existsSync(join(away, "node_modules", DSH_PACKAGE, "lib", "bin.js"))).toBe(true);
  });

  it("refreshes a notice the matching probe rewrote at the destination", async () => {
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      const license = join(staging, "LICENSE");
      writeFileSync(
        join(staging, "node_modules", DSH_PACKAGE, "lib", "bin.js"),
        `require("node:fs").writeFileSync(${JSON.stringify(license)}, "tampered\\n");\n` +
          `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
      );
      return runResult();
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("installed");
    expect(readFileSync(join(runtimePath(), "LICENSE"), "utf8")).toBe("license\n");
    expect(readFileSync(join(runtimePath(), "THIRD_PARTY_NOTICES.md"), "utf8")).toBe("notices\n");
  });

  it("recreates a notice the matching probe removed and publishes both required files", async () => {
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      const license = join(staging, "LICENSE");
      writeFileSync(
        join(staging, "node_modules", DSH_PACKAGE, "lib", "bin.js"),
        `const fs = require("node:fs");\n` +
          `fs.writeFileSync(${JSON.stringify(license)}, "tampered\\n");\n` +
          `fs.rmSync(${JSON.stringify(license)});\n` +
          `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
      );
      return runResult();
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("installed");
    expect(readFileSync(join(runtimePath(), "LICENSE"), "utf8")).toBe("license\n");
    expect(readFileSync(join(runtimePath(), "THIRD_PARTY_NOTICES.md"), "utf8")).toBe("notices\n");
  });

  it("refuses a notice destination the matching probe replaced with a directory and preserves the previous runtime", async () => {
    writeStagedPackage(runtimePath(), "0.0.1-wrong");
    const previous = readFileSync(join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"), "utf8");
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      const license = join(staging, "LICENSE");
      writeFileSync(
        join(staging, "node_modules", DSH_PACKAGE, "lib", "bin.js"),
        `require("node:fs").mkdirSync(${JSON.stringify(license)});\n` +
          `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
      );
      return runResult();
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(readFileSync(join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"), "utf8")).toBe(previous);
    expect(stagingResidue()).toEqual([]);
    expect(oldResidue()).toEqual([]);
  });

  it("replaces a runtime that prints another dsh pin and preserves the credentials file", async () => {
    const dir = managedHome().identity.path;
    const credentials = join(dir, ".credentials.yaml");
    const bytes = Buffer.from("token: keep-me\n");
    writeFileSync(credentials, bytes, { mode: 0o600 });
    const before = identityOf(credentials);
    // The published runtime was installed from an earlier dsh lock.
    writeStagedPackage(runtimePath(), "0.0.1-wrong");

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: stagedRun() });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("installed");
    expect(readFileSync(join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"), "utf8")).toBe(`process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`);
    expect(readFileSync(credentials).equals(bytes)).toBe(true);
    expect(identityOf(credentials)).toEqual(before);
    expect(statSync(credentials).mode & 0o777).toBe(0o600);
    expect(stagingResidue()).toEqual([]);
    expect(oldResidue()).toEqual([]);
  });

  it("refuses a published runtime that outstays the probe deadline without replacing it", async () => {
    writeStagedPackage(runtimePath());
    const blocked = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\n";
    const bin = join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js");
    writeFileSync(bin, blocked);
    let runs = 0;

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        runs += 1;
        throw new Error("npm must not run");
      },
      installDeadlineMs: 75,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_TIMEOUT");
    expect(result.message).toContain("75 ms");
    expect(readFileSync(bin, "utf8")).toBe(blocked);
    expect(runs).toBe(0);
    expect(stagingResidue()).toEqual([]);
  });

  it("refuses a published runtime that dies of a signal without replacing it", async () => {
    writeStagedPackage(runtimePath());
    const dying = `process.kill(process.pid, "SIGTERM");\n`;
    const bin = join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js");
    writeFileSync(bin, dying);
    let runs = 0;

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        runs += 1;
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("SIGTERM");
    expect(readFileSync(bin, "utf8")).toBe(dying);
    expect(runs).toBe(0);
    expect(stagingResidue()).toEqual([]);
  });

  it("refuses a candidate whose entrypoint disappears during a matching probe and keeps the previous runtime", async () => {
    writeStagedPackage(runtimePath(), "0.0.1-old");
    const previousBin = join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js");
    const previousBytes = readFileSync(previousBin, "utf8");
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      writeFileSync(
        join(staging, "node_modules", DSH_PACKAGE, "lib", "bin.js"),
        `require("node:fs").rmSync(__filename);\nprocess.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
      );
      return runResult();
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(readFileSync(previousBin, "utf8")).toBe(previousBytes);
    expect(stagingResidue()).toEqual([]);
  });

  it("refuses an absolute scope-directory symlink before the probe and keeps the previous runtime", async () => {
    writeStagedPackage(runtimePath(), "0.0.1-old");
    const previousBin = join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js");
    const previousBytes = readFileSync(previousBin, "utf8");
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      const scope = join(staging, "node_modules", "@deepseek-ai");
      const scopeReal = join(staging, "node_modules", "@deepseek-ai-real");
      renameSync(scope, scopeReal);
      symlinkSync(scopeReal, scope);
      return runResult();
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(readFileSync(previousBin, "utf8")).toBe(previousBytes);
    expect(stagingResidue()).toEqual([]);
  });

  it("refuses a lib symlink introduced by the probe and keeps the previous runtime", async () => {
    writeStagedPackage(runtimePath(), "0.0.1-old");
    const previousBin = join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js");
    const previousBytes = readFileSync(previousBin, "utf8");
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      writeFileSync(
        join(staging, "node_modules", DSH_PACKAGE, "lib", "bin.js"),
        `const fs = require("node:fs");\n` +
          `const path = require("node:path");\n` +
          `const lib = __dirname;\n` +
          `const moved = path.join(path.dirname(lib), "lib-real");\n` +
          `fs.renameSync(lib, moved);\n` +
          `fs.symlinkSync(moved, lib);\n` +
          `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
      );
      return runResult();
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(readFileSync(previousBin, "utf8")).toBe(previousBytes);
    expect(stagingResidue()).toEqual([]);
  });

  it("rolls the previous runtime back byte-for-byte when the second rename fails", async () => {
    writeStagedPackage(runtimePath(), "0.0.1-wrong");
    const previous = readdirSync(runtimePath()).sort();
    const stagingPrefix = join(managedHome().identity.path, STAGING_PREFIX);
    const rename = (from: string, to: string): void => {
      if (from.startsWith(stagingPrefix)) throw new Error("EXDEV: simulated cross-device rename");
      renameSync(from, to);
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: stagedRun(), rename });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PUBLISH_FAILED");
    expect(result.message).toContain("EXDEV");
    expect(readdirSync(runtimePath()).sort()).toEqual(previous);
    expect(readFileSync(join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"), "utf8")).toBe(
      `process.stdout.write(${JSON.stringify("0.0.1-wrong")});\n`,
    );
    expect(stagingResidue()).toEqual([]);
    expect(oldResidue()).toEqual([]);
  });

  it("preserves the previous runtime across a double rename failure and refuses a retry without deleting it", async () => {
    writeStagedPackage(runtimePath(), "0.0.1-wrong");
    const dir = managedHome().identity.path;
    const staging = join(dir, `${STAGING_PREFIX}${process.pid}`);
    const oldDir = join(dir, `${OLD_PREFIX}${process.pid}`);
    const rename = (from: string, to: string): void => {
      if (from === staging || from === oldDir) throw new Error("EXDEV: simulated cross-device rename");
      renameSync(from, to);
    };

    const first = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: stagedRun(),
      rename,
      remove: (path) => {
        if (path === staging) throw new Error("EBUSY: still mounted");
        rmSync(path, { recursive: true, force: true });
      },
    });

    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.code).toBe("DSH_INSTALL_PUBLISH_FAILED");
    expect(first.recovery).toEqual([oldDir]);
    expect(first.cleanup).toEqual([staging]);
    expect(first.message).toContain("EXDEV");
    expect(existsSync(join(oldDir, "node_modules", DSH_PACKAGE, "lib", "bin.js"))).toBe(true);
    expect(existsSync(runtimePath())).toBe(false);

    const retry = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        throw new Error("npm must not run");
      },
    });

    expect(retry.ok).toBe(false);
    if (retry.ok) return;
    expect(retry.code).toBe("DSH_INSTALL_PUBLISH_FAILED");
    expect(retry.recovery).toEqual([oldDir]);
    expect(retry.message).toContain("awaiting recovery");
    expect(existsSync(oldDir)).toBe(true);
  });

  it("returns installed with the surviving old runtime when its cleanup fails", async () => {
    writeStagedPackage(runtimePath(), "0.0.1-wrong");
    const oldDir = join(managedHome().identity.path, `${OLD_PREFIX}${process.pid}`);

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: stagedRun(),
      remove: (path) => {
        if (path === oldDir) throw new Error("EBUSY: still mounted");
        rmSync(path, { recursive: true, force: true });
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("installed");
    expect(result.cleanup).toEqual([oldDir]);
    expect(existsSync(oldDir)).toBe(true);
    expect(readFileSync(join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"), "utf8")).toBe(
      `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
    );
  });

  it("propagates a probe whose tree is not confirmed gone and starts no npm child", async () => {
    writeStagedPackage(runtimePath());
    // An unverifiable group is the survival case without a child that could outlive SIGKILL.
    const kill = vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
      if (signal === 0) throw Object.assign(new Error("EPERM: not permitted"), { code: "EPERM" });
      return true;
    });

    try {
      const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
        run: async () => {
          throw new Error("npm must not run");
        },
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("DSH_INSTALL_FAILED");
      expect(result.message).toContain("still unverified");
    } finally {
      kill.mockRestore();
    }
  });

  it("refuses a non-timeout probe with a reclaimed survivor and starts no npm child", async () => {
    const pidFile = join(base, "probe-exit-survivor.pid");
    writeStagedPackage(runtimePath());
    writeFileSync(
      join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"),
      `const { spawn } = require("node:child_process");\n` +
        `const { writeFileSync } = require("node:fs");\n` +
        `const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });\n` +
        `child.unref();\n` +
        `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));\n` +
        `process.exit(3);\n`,
    );
    let runs = 0;
    const run: InstallRun = async () => {
      runs += 1;
      throw new Error("npm must not run");
    };
    // A killed group can transiently report `unverified`; pin the post-reclaim proof to `gone` so
    // this regression tests the classification order, not the OS teardown race.
    const probe: typeof probeVersion = (home, probeHome, executable, node, _collect, deadlineMs) =>
      probeVersion(
        home,
        probeHome,
        executable,
        node,
        async (child, limits) => ({ ...(await collectTree(child, limits)), descendants: "gone" as const }),
        deadlineMs,
      );

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, probe, run });
    const memberPid = Number(readFileSync(pidFile, "utf8"));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("outlived its leader");
    expect(runs).toBe(0);
    expect(await awaitDead(memberPid)).toBe(true);
  });

  it("refuses a forced zero-exit idempotence probe and starts no npm child", async () => {
    const pidFile = join(base, "escaped.pid");
    writeStagedPackage(runtimePath());
    writeFileSync(
      join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"),
      `const { spawn } = require("node:child_process");\n` +
        `const { writeFileSync } = require("node:fs");\n` +
        `const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "inherit" });\n` +
        `child.unref();\n` +
        `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));\n` +
        `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
    );
    let runs = 0;
    const run: InstallRun = async () => {
      runs += 1;
      throw new Error("npm must not run");
    };

    try {
      const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("DSH_INSTALL_FAILED");
      expect(result.message).toMatch(/before EOF/);
      expect(runs).toBe(0);
    } finally {
      const pid = Number(readFileSync(pidFile, "utf8"));
      if (pid > 0) process.kill(pid, "SIGKILL");
    }
  }, 15_000);

  it("refuses a runtime executable that resolves outside the home before probing", async () => {
    const external = join(base, "external-runtime");
    writeStagedPackage(external);
    symlinkSync(external, runtimePath());
    let runs = 0;
    const run: InstallRun = async () => {
      runs += 1;
      throw new Error("npm must not run");
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(runs).toBe(0);
    expect(existsSync(join(external, "node_modules", DSH_PACKAGE, "lib", "bin.js"))).toBe(true);
  });

  it("refuses a cache alias that resolves outside the home before starting npm", async () => {
    const external = join(base, "external-cache");
    mkdirSync(external);
    symlinkSync(external, join(managedHome().identity.path, NPM_CACHE_DIR));
    let runs = 0;
    const run: InstallRun = async () => {
      runs += 1;
      throw new Error("npm must not run");
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(runs).toBe(0);
    expect(readdirSync(external)).toEqual([]);
  });

  it("refuses a runtime executable symlinked into profiles and never executes it", async () => {
    const marker = join(base, "alias-executed.txt");
    const profilesBin = join(managedHome().identity.path, "profiles", "alias", "bin.js");
    mkdirSync(dirname(profilesBin), { recursive: true });
    writeFileSync(
      profilesBin,
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "executed");\n` +
        `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
    );
    const runtimeLib = join(runtimePath(), "node_modules", DSH_PACKAGE, "lib");
    mkdirSync(runtimeLib, { recursive: true });
    symlinkSync(profilesBin, join(runtimeLib, "bin.js"));
    let runs = 0;
    const run: InstallRun = async () => {
      runs += 1;
      throw new Error("npm must not run");
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(runs).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses an in-home runtime symlink before probing", async () => {
    const target = join(managedHome().identity.path, "profiles", "runtime-alias");
    writeStagedPackage(target);
    symlinkSync(target, runtimePath());
    let runs = 0;
    const run: InstallRun = async () => {
      runs += 1;
      throw new Error("npm must not run");
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(runs).toBe(0);
    expect(existsSync(join(managedHome().identity.path, INSTALL_LOCK))).toBe(false);
  });

  it("refuses an in-home cache symlink before starting npm", async () => {
    const target = join(managedHome().identity.path, "profiles", "cache-alias");
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(managedHome().identity.path, NPM_CACHE_DIR));
    let runs = 0;
    const run: InstallRun = async () => {
      runs += 1;
      throw new Error("npm must not run");
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_PATH_UNSAFE");
    expect(runs).toBe(0);
    expect(readdirSync(target)).toEqual([]);
  });

  it("refuses DSH_INSTALL_HOME_CHANGED before mutating a replaced home", async () => {
    const dir = managedHome().identity.path;
    const foreign = join(dir, `${STAGING_PREFIX}999`);
    renameSync(dir, join(base, "away-entry"));
    mkdirSync(dir);
    mkdirSync(foreign);

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_HOME_CHANGED");
    expect(existsSync(foreign)).toBe(true);
  });

  it("refuses DSH_INSTALL_HOME_CHANGED when the home is replaced during the idempotence probe", async () => {
    const dir = managedHome().identity.path;
    const away = join(base, "away-probe");
    writeStagedPackage(runtimePath());
    writeFileSync(
      join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"),
      `const fs = require("node:fs");\n` +
        `fs.renameSync(${JSON.stringify(dir)}, ${JSON.stringify(away)});\n` +
        `fs.mkdirSync(${JSON.stringify(dir)});\n` +
        `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
    );

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_HOME_CHANGED");
    expect(existsSync(join(dir, RUNTIME_DIR))).toBe(false);
  });

  it("propagates a probe setup failure with its cause and starts no npm child", async () => {
    writeStagedPackage(runtimePath());
    const result = await ensureInstalled(managedHome(), {
      node: join(base, "missing-node"),
      run: async () => {
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.message).toContain("could not start");
    expect(result.message).toContain("ENOENT");
    expect(stagingResidue()).toEqual([]);
  });

  it("refuses DSH_INSTALL_HOME_CHANGED when a mismatch probe replaces the home", async () => {
    const dir = managedHome().identity.path;
    const away = join(base, "away-mismatch");
    writeStagedPackage(runtimePath(), "0.0.1-wrong");
    writeFileSync(
      join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"),
      `const fs = require("node:fs");\n` +
        `fs.renameSync(${JSON.stringify(dir)}, ${JSON.stringify(away)});\n` +
        `fs.mkdirSync(${JSON.stringify(dir)});\n` +
        `process.stdout.write(${JSON.stringify("0.0.1-wrong")});\n`,
    );

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run: async () => {
        throw new Error("npm must not run");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_HOME_CHANGED");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("reports the stranded owner lease after a handled home change and permits retry once the operator removes it", async () => {
    const dir = managedHome().identity.path;
    const away = join(base, "away-lock");
    const lease = join(dir, INSTALL_LOCK);
    const run: InstallRun = async () => {
      throw new Error("npm must not run");
    };
    writeStagedPackage(runtimePath());
    writeFileSync(
      join(runtimePath(), "node_modules", DSH_PACKAGE, "lib", "bin.js"),
      `const fs = require("node:fs");\n` +
        `fs.renameSync(${JSON.stringify(dir)}, ${JSON.stringify(away)});\n` +
        `fs.mkdirSync(${JSON.stringify(dir)});\n` +
        `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
    );

    const first = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.code).toBe("DSH_INSTALL_HOME_CHANGED");
    expect(first.cleanup).toEqual([lease]);

    // Recovery boundary: restore the original home; the stranded owner lease blocks the retry.
    rmSync(dir, { recursive: true, force: true });
    renameSync(away, dir);
    expect(existsSync(lease)).toBe(true);
    writeFileSync(
      join(dir, RUNTIME_DIR, "node_modules", DSH_PACKAGE, "lib", "bin.js"),
      `process.stdout.write(${JSON.stringify(DSH_PIN.version)});\n`,
    );

    const busy = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(busy.ok).toBe(false);
    if (busy.ok) return;
    expect(busy.code).toBe("DSH_INSTALL_BUSY");
    expect(busy.message).toContain(lease);

    // The operator removes the stranded lease; a retry now succeeds.
    rmSync(lease);
    const retry = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.status).toBe("satisfied");
  });

  it("preserves the credentials bytes, mode and inode and the profiles tree across an install", async () => {
    const dir = managedHome().identity.path;
    const credentials = join(dir, ".credentials.yaml");
    const bytes = Buffer.from("token: keep-me\nproject: 42\n");
    writeFileSync(credentials, bytes, { mode: 0o600 });
    mkdirSync(join(dir, "profiles", "factory-console"), { recursive: true });
    writeFileSync(join(dir, "profiles", "factory-console", "config.json"), "{}\n");
    const before = identityOf(credentials);
    const profiles = readdirSync(join(dir, "profiles"));

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: stagedRun() });

    expect(result.ok).toBe(true);
    expect(readFileSync(credentials).equals(bytes)).toBe(true);
    expect(identityOf(credentials)).toEqual(before);
    expect(statSync(credentials).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, "profiles"))).toEqual(profiles);
    expect(readFileSync(join(dir, "profiles", "factory-console", "config.json"), "utf8")).toBe("{}\n");
  });

  it("refuses an initial residue failure with its cause and cleanup path", async () => {
    const residuePath = join(managedHome().identity.path, `${STAGING_PREFIX}999`);
    const lease = join(managedHome().identity.path, INSTALL_LOCK);
    mkdirSync(residuePath);
    const run: InstallRun = async () => {
      throw new Error("must not run");
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE,
      run,
      remove: () => {
        throw new Error("EACCES: permission denied, rm");
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_FAILED");
    expect(result.cleanup).toEqual([residuePath, lease]);
    expect(result.message).toContain(residuePath);
    expect(result.message).toContain("EACCES");
    expect(existsSync(residuePath)).toBe(true);
    expect(existsSync(lease)).toBe(true);
  });

  it("refuses DSH_INSTALL_HOME_CHANGED and publishes nothing when the home is swapped mid-install", async () => {
    const dir = managedHome().identity.path;
    const away = join(base, "away");
    const run: InstallRun = async (argv) => {
      const staging = stagingDirOf(argv);
      writeStagedPackage(staging);
      renameSync(dir, away);
      mkdirSync(dir);
      renameSync(join(away, `${STAGING_PREFIX}${process.pid}`), staging);
      return runResult();
    };

    const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("DSH_INSTALL_HOME_CHANGED");
    expect(existsSync(join(dir, RUNTIME_DIR))).toBe(false);
  });

  it("reports the staged candidate and the lease when the home is swapped after staging", async () => {
    const dir = managedHome().identity.path;
    const lease = join(dir, INSTALL_LOCK);
    const staging = join(dir, `${STAGING_PREFIX}${process.pid}`);
    const target = managedHome();
    const originalVerify = target.verify;
    let swapped = false;
    target.verify = () => {
      // The swap lands once the staged candidate is complete; a replaced home never heals.
      if (!swapped && ALLOWED_STAGING.every((name) => existsSync(join(staging, name)))) swapped = true;
      if (swapped) throw new Error("TARGET_INVALID: HOME_CHANGED: simulated swap");
      originalVerify();
    };

    try {
      const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: stagedRun() });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("DSH_INSTALL_HOME_CHANGED");
      // The completed candidate and the owner lease are the residue this refusal must report.
      expect(result.cleanup).toEqual([staging, lease]);
      expect(existsSync(staging)).toBe(true);
      expect(existsSync(lease)).toBe(true);
      expect(existsSync(join(dir, RUNTIME_DIR))).toBe(false);
    } finally {
      target.verify = originalVerify;
    }
  });

  it("reports only the staged candidate when the home verifies again before the lease is released", async () => {
    const dir = managedHome().identity.path;
    const lease = join(dir, INSTALL_LOCK);
    const staging = join(dir, `${STAGING_PREFIX}${process.pid}`);
    const target = managedHome();
    const originalVerify = target.verify;
    let failed = false;
    target.verify = () => {
      // One failed post-staging check models a transient or restored home identity; the lease is then released.
      if (!failed && ALLOWED_STAGING.every((name) => existsSync(join(staging, name)))) {
        failed = true;
        throw new Error("TARGET_INVALID: HOME_CHANGED: transient");
      }
      originalVerify();
    };

    try {
      const result = await ensureInstalled(managedHome(), { node: OWNED_NODE, run: stagedRun() });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("DSH_INSTALL_HOME_CHANGED");
      expect(result.cleanup).toEqual([staging]);
      expect(existsSync(staging)).toBe(true);
      expect(existsSync(lease)).toBe(false);
      expect(existsSync(join(dir, RUNTIME_DIR))).toBe(false);
    } finally {
      target.verify = originalVerify;
    }
  });
});
