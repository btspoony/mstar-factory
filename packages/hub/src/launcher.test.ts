import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { APP_RELEASE_LOCK } from "./release-lock.js";

/** The shipped entry script, as it is installed. */
const LAUNCHER = readFileSync(fileURLToPath(new URL("../bin/hub", import.meta.url)), "utf8");

/** Every external command the launcher is allowed to run, all fixed system binaries. */
const TOOLS = [
  "uname",
  "readlink",
  "dirname",
  "cat",
  "ls",
  "id",
  "sed",
  "mktemp",
  "chmod",
  "rm",
  "rmdir",
  "find",
  "stat",
  "sort",
  "uniq",
  "tar",
  "perl",
  "chflags",
  "basename",
  "shasum",
  "sha256sum",
  "curl",
] as const;

/** The script lines that are not blank and not a whole-line comment. */
const executableLines = LAUNCHER.split("\n").filter(
  (line) => line.trim() !== "" && !line.trimStart().startsWith("#"),
);

/** The absolute commands the launcher starts directly, each for the one reason its comment names. */
const DIRECT_LINES = [
  /^\s*(?:if|elif) \[ (?:! )?-x \/usr\/bin\/(?:shasum|sha256sum|perl|curl) \]; then$/, // presence probes
  /^\s*sha_command=\/usr\/bin\/sha(?:sum|256sum)$/, // the digest command, started through `tool`
  /^\s*\/usr\/bin\/curl -q --fail /, // the one transport command: keeps the caller's proxy settings
];

/** The line without its quoted words, so paths and messages never read as a command. */
function unquoted(line: string): string {
  return line.replace(/"(?:[^"\\]|\\.)*"/g, "").replace(/'(?:[^'\\]|\\.)*'/g, "");
}

/** The tool invocations on `line` that do not run under `tool` (or under `find -exec`). */
function unrouted(line: string): string[] {
  const text = unquoted(line);
  const found: string[] = [];
  for (const name of TOOLS) {
    const pattern = new RegExp(`(?<![\\w/.-])(?:/usr/bin/)?${name}(?![\\w.-])`, "g");
    for (const match of text.matchAll(pattern)) {
      const prefix = text.slice(0, match.index);
      // `tool cmd`, `tool sub cmd`, `find ... -exec cmd`: the tool wrapper, or a child of it.
      if (/\btool(\s+\S+)*\s+$/.test(prefix) || /-exec\s+$/.test(prefix)) continue;
      found.push(`${name}: ${line.trim()}`);
    }
  }
  return found;
}

describe("shipped launcher", () => {
  it("pins one fixed tool environment before any external command", () => {
    // Exactly one PATH, the system directories, exported with the other fixed values before the
    // script resolves anything.
    expect(executableLines.filter((line) => /^PATH=/.test(line))).toEqual(["PATH=/usr/bin:/bin"]);
    expect(executableLines).toContain("export PATH HOME TMPDIR LC_ALL");
    expect(executableLines.indexOf("PATH=/usr/bin:/bin")).toBeLessThan(
      executableLines.indexOf("export PATH HOME TMPDIR LC_ALL"),
    );
    expect(executableLines.indexOf("export PATH HOME TMPDIR LC_ALL")).toBeLessThan(
      executableLines.indexOf("self=$0"),
    );
    // The caller's PATH is never consulted: no `command -v`, no `$PATH` reference, no `env` shebang.
    expect(executableLines.filter((line) => line.includes("command -v"))).toEqual([]);
    expect(executableLines.filter((line) => line.includes("$PATH") || line.includes("${PATH"))).toEqual([]);
    expect(LAUNCHER).not.toMatch(/^#!.*env /m);

    // Every mention of curl outside a comment is the absolute system binary.
    const curlLines = executableLines.filter((line) => /\bcurl\b/.test(line));
    expect(curlLines.length).toBeGreaterThan(0);
    for (const line of curlLines) expect(line).toContain("/usr/bin/curl");

    // The download is the official URL, and the interpreter gate stays in the script.
    expect(LAUNCHER).toContain("https://nodejs.org/dist/v");
    expect(LAUNCHER).toContain("NODE_RUNTIME_EXECUTABLE_MISMATCH");
    // `-q` is the first curl option, so a caller's `~/.curlrc` cannot affect the transport.
    expect(LAUNCHER).toMatch(/\/usr\/bin\/curl -q --fail /);
    expect(LAUNCHER).not.toMatch(/\/usr\/bin\/curl --fail/);
  });

  it("clears every exported name outside the allowlist before the first external command", () => {
    // The boundary is an allowlist, not a blacklist: `export -p` is read back through a here-document
    // so the `unset` runs in this shell, and a caller-enabled allexport is switched off first.
    expect(LAUNCHER).toContain("set +a");
    expect(LAUNCHER).toContain("exported=$(export -p)");
    expect(LAUNCHER).toContain("while IFS= read -r line; do");
    expect(LAUNCHER).toMatch(/done <<EOF\n\$exported\nEOF\n/);
    // A pipeline would run the loop in a subshell and unset nothing in this one.
    expect(LAUNCHER).not.toMatch(/export -p\s*\|/);
    // The clear runs before any tool can start and long before the download.
    expect(LAUNCHER.indexOf("exported=$(export -p)")).toBeLessThan(LAUNCHER.indexOf("tool() {"));
    expect(LAUNCHER.indexOf("exported=$(export -p)")).toBeLessThan(LAUNCHER.indexOf("/usr/bin/curl -q"));

    const block = /exported=\$\(export -p\)[\s\S]*?done <<EOF\n\$exported\nEOF/.exec(LAUNCHER)?.[0] ?? "";
    expect(block).not.toBe("");
    // Only these survive: the fixed values, the path variables the shell owns, the state directory
    // and its optional Hub settings, the proxy variables and the CA variables.
    for (const allowed of [
      "PATH",
      "HOME",
      "TMPDIR",
      "LC_ALL",
      "PWD",
      "MSTAR_HUB_STATE_DIR",
      "MSTAR_DSH_HOME",
      "MSTAR_HUB_PORT",
      "MSTAR_LOCK_DIR",
      "http_proxy",
      "https_proxy",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "all_proxy",
      "NO_PROXY",
      "no_proxy",
      "SSL_CERT_FILE",
      "CURL_CA_BUNDLE",
      "NODE_EXTRA_CA_CERTS",
    ]) {
      expect(block).toMatch(new RegExp(`\\b${allowed}\\b`));
    }
    // An exported name that is not one of them is unset, never passed through.
    expect(block).toContain('unset "$name"');
  });

  it("refuses a symlinked state directory before any selection or download", () => {
    // The link has to be seen after normalization (so `link/` is `link`) and refused before the
    // selection fast path, the download and every child.
    expect(LAUNCHER).toContain('if [ -L "$state" ]; then');
    expect(LAUNCHER).toContain("NODE_RUNTIME_PATH_UNSAFE: MSTAR_HUB_STATE_DIR is a symbolic link");
    expect(LAUNCHER.indexOf('if [ -L "$state" ]; then')).toBeLessThan(
      LAUNCHER.indexOf("readlink \"$state/runtime/node\""),
    );
    expect(LAUNCHER.indexOf('if [ -L "$state" ]; then')).toBeLessThan(LAUNCHER.indexOf("/usr/bin/curl -q"));
    // Normalization still runs first, so the trailing-separator spelling sees the link.
    expect(LAUNCHER.indexOf("trimmed=${state%/}")).toBeLessThan(LAUNCHER.indexOf('if [ -L "$state" ]; then'));
  });

  it("refuses an exported name it cannot clear, before any child starts", () => {
    // Bash prints readonly exports as `declare -rx NAME=...` (and readonly arrays as `-ar`), while
    // export/readonly listings print `export NAME=...` / `readonly NAME=...`: one parser reads all
    // of them, and a name that is not a plain identifier is skipped instead of being unset.
    expect(LAUNCHER).toContain("readonly_listing=$(readonly -p 2>/dev/null || :)");
    expect(LAUNCHER).toContain('"declare -"*');
    expect(LAUNCHER).toContain('name=${name%%=*}');
    expect(LAUNCHER).toContain('case " $readonly_names " in');
    // A name outside the allowlist that cannot be cleared is a refusal by name, never ignored: the
    // read-only case is decided before the `unset`, because some shells abort the whole script when
    // a read-only name is unset.
    expect(LAUNCHER).toContain("HUB_ENV_UNSET_FAILED");
    expect(LAUNCHER).toContain('if ! unset "$name" 2>/dev/null; then');
    expect(LAUNCHER).not.toContain('unset "$name" 2>/dev/null || :');
    expect(LAUNCHER.indexOf("HUB_ENV_UNSET_FAILED")).toBeLessThan(LAUNCHER.indexOf("tool() {"));
    expect(LAUNCHER.indexOf("HUB_ENV_UNSET_FAILED")).toBeLessThan(LAUNCHER.indexOf("/usr/bin/curl -q"));
  });

  it("starts every external tool in one minimal environment", () => {
    // `tool` is the only way a system binary is started: an empty environment carrying the fixed
    // PATH and the caller's own home and temporary directory, nothing else.
    expect(LAUNCHER).toContain(
      'tool() {\n  /usr/bin/env -i PATH=/usr/bin:/bin HOME="${HOME:-/}" TMPDIR="${TMPDIR:-/tmp}" "$@"\n}',
    );
    // No system binary is invoked outside `tool`: no bare name, no bare substitution, no bare
    // pipeline element, so nothing the caller exported can reach a verification, extraction or
    // settlement tool.
    const bare = executableLines
      .filter((line) => !DIRECT_LINES.some((direct) => direct.test(line)))
      .flatMap((line) => unrouted(line));
    expect(bare).toEqual([]);
  });

  it("hands the caller's argv to the CLI through the same minimal environment", () => {
    const runCli = /run_cli\(\) \{[\s\S]*?\n\}/.exec(LAUNCHER)?.[0] ?? "";
    expect(runCli).not.toBe("");
    // The owned Node and cli.ts start from an emptied environment holding only the state directory
    // and the optional Hub settings; the caller's argv is passed through untouched.
    expect(runCli).toContain("exec /usr/bin/env -i PATH=/usr/bin:/bin");
    expect(runCli).toContain('MSTAR_HUB_STATE_DIR="$state"');
    expect(runCli).toContain('MSTAR_DSH_HOME="${MSTAR_DSH_HOME:-}"');
    expect(runCli).toContain('MSTAR_HUB_PORT="${MSTAR_HUB_PORT:-}"');
    expect(runCli).toContain('MSTAR_LOCK_DIR="${MSTAR_LOCK_DIR:-}"');
    expect(runCli).toContain('sh "$run_node" "$root/src/cli.ts" "$@"');
    expect(runCli).toContain('exec "$@"');
    // An unset optional setting stays unset in the child instead of becoming an empty string.
    expect(runCli).toContain('[ -n "$MSTAR_DSH_HOME" ] || unset MSTAR_DSH_HOME');
    expect(runCli).toContain('[ -n "$MSTAR_HUB_PORT" ] || unset MSTAR_HUB_PORT');
    expect(runCli).toContain('[ -n "$MSTAR_LOCK_DIR" ] || unset MSTAR_LOCK_DIR');
    // Both handoffs go through it: the selected release and the bootstrapped one.
    expect(LAUNCHER).toContain('run_cli "$canonical_node" "$@"');
    expect(LAUNCHER).toContain('run_cli "$published" "$@"');
    expect(LAUNCHER).not.toContain('exec "$canonical_node"');
    expect(LAUNCHER).not.toContain('exec "$published"');
    // The temporary interpreter that installs is started the same way.
    expect(LAUNCHER).toContain('tool "$temporary_node" "$root/src/runtime/bootstrap-install.ts"');
  });

  it("reads no test archive or URL variable", () => {
    expect(LAUNCHER).not.toMatch(/MSTAR_E2E_/);
  });

  it("strips inherited interpreter and loader controls before starting a child", () => {
    const block = /for injected in ([\s\S]*?); do\n\s*unset "\$injected"(?: 2>\/dev\/null \|\| :)?\n\s*done/.exec(
      LAUNCHER,
    );
    expect(block).not.toBeNull();
    const listed = block?.[1] ?? "";
    for (const control of [
      "LD_PROFILE",
      "LD_AUDIT",
      "NODE_OPTIONS",
      "NODE_PATH",
      "PERL5OPT",
      "PERL5LIB",
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "DYLD_INSERT_LIBRARIES",
      "DYLD_LIBRARY_PATH",
      "BASH_ENV",
      "ENV",
      "CDPATH",
    ]) {
      expect(listed).toContain(control);
    }
  });

  it("binds the post-bootstrap exec to the reported release path", () => {
    // The public `runtime/node` link is only the selection source; no exec may reopen it.
    expect(LAUNCHER).not.toContain("runtime/node/bin/node");
    expect(LAUNCHER).toContain('"$published_root"/*');
    expect(LAUNCHER).toContain('run_cli "$published" "$@"');
  });
});

/** The Node target this host runs, in the launcher's own `uname` spelling. */
function hostTarget(): string | undefined {
  const platform = process.platform === "darwin" || process.platform === "linux" ? process.platform : undefined;
  const arch = process.arch === "arm64" || process.arch === "x64" ? process.arch : undefined;
  return platform === undefined || arch === undefined ? undefined : `${platform}-${arch}`;
}

const fixtureDirs: string[] = [];

afterEach(() => {
  for (const dir of fixtureDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  readonly launcher: string;
  readonly lock: string;
  readonly snapshots: string;
  readonly state: string;
  readonly tmp: string;
  readonly witness: string;
}

/**
 * A package copy whose Node pin is backed by a script this test owns. The shipped launcher runs that
 * script only after its own admission, so the witness file it appends to proves whether any Node
 * candidate executed; the empty temporary directory proves whether a download started.
 */
function buildFixture(target: string, lockNode: string, compact = false): Fixture {
  const base = mkdtempSync(join(tmpdir(), "mstar-launcher-"));
  fixtureDirs.push(base);
  const pkg = join(base, "pkg");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  mkdirSync(join(pkg, "src"), { recursive: true });
  copyFileSync(fileURLToPath(new URL("../bin/hub", import.meta.url)), join(pkg, "bin", "hub"));
  chmodSync(join(pkg, "bin", "hub"), 0o755);
  writeFileSync(join(pkg, "src", "cli-usage.txt"), "usage\n");
  writeFileSync(join(pkg, "src", "cli.ts"), "");

  const witness = join(base, "witness.txt");
  const script =
    `#!/bin/sh\nprintf 'ran\\n' >> ${JSON.stringify(witness)}\n` +
    `case \${1:-} in --version) printf 'v24.23.0' ;; esac\nexit 0\n`;
  const digest = createHash("sha256").update(script).digest("hex");
  const archive = "a".repeat(64);
  const lock = join(pkg, "src", "release-lock.json");
  const snapshots = join(pkg, "src", "dsh", "snapshots");
  mkdirSync(snapshots, { recursive: true });
  const shippedSnapshots = fileURLToPath(new URL("../src/dsh/snapshots/", import.meta.url));
  for (const name of ["headless.json", "sdk.json", "console.json", "sdk-closure.json"]) {
    copyFileSync(join(shippedSnapshots, name), join(snapshots, name));
  }
  writeFileSync(join(pkg, "src", "node-runtime-release.txt"), `version 24.23.0\n${target} ${archive}\n${target}.node ${digest}\n`);
  // The fixture copies the shipped snapshots, so its lock must name the shipped dsh and range.
  const lockText = JSON.stringify(
    {
      appVersion: "0.1.0",
      node: lockNode,
      dsh: APP_RELEASE_LOCK.dsh,
      nodeRange: APP_RELEASE_LOCK.nodeRange,
    },
    null,
    compact ? undefined : 2,
  );
  writeFileSync(lock, `${lockText}\n`);

  const state = join(base, "state");
  const releases = join(state, "runtime", "releases");
  const release = join(releases, `24.23.0-${archive}`);
  mkdirSync(join(release, "bin"), { recursive: true });
  mkdirSync(join(release, "lib", "node_modules", "npm", "bin"), { recursive: true });
  writeFileSync(join(release, "bin", "node"), script);
  chmodSync(join(release, "bin", "node"), 0o755);
  writeFileSync(join(release, "lib", "node_modules", "npm", "bin", "npm-cli.js"), "");
  writeFileSync(
    join(release, ".mstar-node-runtime.json"),
    `{"version":"24.23.0","target":"${target}","archiveSha256":"${archive}","executableSha256":"${digest}"}`,
  );
  for (const dir of [
    state,
    join(state, "runtime"),
    releases,
    release,
    join(release, "bin"),
    join(release, "lib"),
    join(release, "lib", "node_modules"),
    join(release, "lib", "node_modules", "npm"),
    join(release, "lib", "node_modules", "npm", "bin"),
  ]) {
    chmodSync(dir, 0o700);
  }
  symlinkSync(join("releases", `24.23.0-${archive}`), join(state, "runtime", "node"));
  const tmp = join(base, "tmp");
  mkdirSync(tmp, { mode: 0o700 });
  return { launcher: join(pkg, "bin", "hub"), lock, snapshots, state, tmp, witness };
}

function execute(fixture: Fixture, argv: readonly string[]) {
  return spawnSync("/bin/sh", [fixture.launcher, ...argv], {
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: process.env.HOME ?? "/",
      TMPDIR: fixture.tmp,
      MSTAR_HUB_STATE_DIR: fixture.state,
    },
  });
}

const hostTargetName = hostTarget();

if (hostTargetName !== undefined) {
  describe("release lock preflight", () => {
    it.each([
      { label: "runtime install", argv: ["runtime", "install"] },
      { label: "serve", argv: ["serve"] },
    ])("refuses a mismatched lock before any Node candidate runs for $label", ({ argv }) => {
      const fixture = buildFixture(hostTargetName, "24.23.1");

      const run = execute(fixture, argv);

      expect(existsSync(fixture.witness)).toBe(false);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(
        "hub: VERSION_LOCK_MISMATCH: release lock node 24.23.1 != manifest 24.23.0",
      );
      // No publication and no download work directory: nothing ran after the refusal.
      expect(readdirSync(fixture.state).sort()).toEqual(["runtime"]);
      expect(readdirSync(fixture.tmp)).toEqual([]);
    });

    it("refuses a missing lock before any Node candidate runs", () => {
      const fixture = buildFixture(hostTargetName, "24.23.0");
      rmSync(fixture.lock);

      const run = execute(fixture, ["runtime", "install"]);

      expect(run.status).toBe(1);
      expect(run.stderr).toContain("hub: RELEASE_LOCK_INVALID:");
      expect(existsSync(fixture.witness)).toBe(false);
      expect(readdirSync(fixture.tmp)).toEqual([]);
    });

    it("refuses a stale snapshot pin before any Node candidate runs", () => {
      const fixture = buildFixture(hostTargetName, "24.23.0");
      const headless = join(fixture.snapshots, "headless.json");
      const document = JSON.parse(readFileSync(headless, "utf8")) as { $snapshot: { pin: string } };
      document.$snapshot.pin = "0.0.1-stale";
      writeFileSync(headless, JSON.stringify(document));
      const { dsh } = JSON.parse(readFileSync(fixture.lock, "utf8")) as { dsh: string };

      const run = execute(fixture, ["runtime", "install"]);

      expect(existsSync(fixture.witness)).toBe(false);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(`hub: VERSION_LOCK_MISMATCH: release lock dsh ${dsh} != snapshot`);
      expect(run.stderr).toContain("headless.json");
      expect(readdirSync(fixture.state).sort()).toEqual(["runtime"]);
      expect(readdirSync(fixture.tmp)).toEqual([]);
    });

    it("accepts a valid single-line lock and runs the admitted candidate", () => {
      const fixture = buildFixture(hostTargetName, "24.23.0", true);

      const run = execute(fixture, ["runtime", "install"]);

      // The same object in either layout passes the schema check and the Node pin comparison.
      expect(run.stderr).not.toContain("RELEASE_LOCK_INVALID");
      expect(run.stderr).not.toContain("VERSION_LOCK_MISMATCH");
      expect(existsSync(fixture.witness)).toBe(true);
    });

    it.each([
      {
        label: "malformed JSON with a matching node line",
        lock: '{"appVersion":"0.1.0","node":"24.23.0","dsh":"0.2.3-alpha.3","nodeRange":"^24.22.3 || >=26.13.1",}\n',
      },
      {
        label: "a missing appVersion",
        lock: '{"node":"24.23.0","dsh":"0.2.3-alpha.3","nodeRange":"^24.22.3 || >=26.13.1"}\n',
      },
      {
        label: "a missing dsh",
        lock: '{"appVersion":"0.1.0","node":"24.23.0","nodeRange":"^24.22.3 || >=26.13.1"}\n',
      },
      {
        label: "a missing nodeRange",
        lock: '{"appVersion":"0.1.0","node":"24.23.0","dsh":"0.2.3-alpha.3"}\n',
      },
      {
        label: "a non-range nodeRange",
        lock: '{"appVersion":"0.1.0","node":"24.23.0","dsh":"0.2.3-alpha.3","nodeRange":"~24.22.3"}\n',
      },
      {
        label: "an unknown key",
        lock: '{"appVersion":"0.1.0","node":"24.23.0","dsh":"0.2.3-alpha.3","nodeRange":"^24.22.3","extra":"x"}\n',
      },
      {
        label: "a non-exact dsh version",
        lock: '{"appVersion":"0.1.0","node":"24.23.0","dsh":"0.2","nodeRange":"^24.22.3"}\n',
      },
    ])("refuses $label before any Node candidate runs", ({ lock }) => {
      const fixture = buildFixture(hostTargetName, "24.23.0", true);
      writeFileSync(fixture.lock, lock);

      const run = execute(fixture, ["runtime", "install"]);

      expect(existsSync(fixture.witness)).toBe(false);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("hub: RELEASE_LOCK_INVALID:");
      expect(readdirSync(fixture.state).sort()).toEqual(["runtime"]);
      expect(readdirSync(fixture.tmp)).toEqual([]);
    });
  });
}
