import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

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
  /^\s*\/usr\/bin\/curl --fail /, // the one transport command: keeps the caller's proxy settings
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
    // Exactly one PATH, the system directories, exported before the script resolves anything.
    expect(executableLines.filter((line) => /^PATH=/.test(line))).toEqual(["PATH=/usr/bin:/bin"]);
    expect(executableLines).toContain("export PATH");
    expect(executableLines.indexOf("PATH=/usr/bin:/bin")).toBeLessThan(executableLines.indexOf("export PATH"));
    expect(executableLines.indexOf("export PATH")).toBeLessThan(executableLines.indexOf("self=$0"));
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
    const block = /for injected in ([\s\S]*?); do\n\s*unset "\$injected"\n\s*done/.exec(LAUNCHER);
    expect(block).not.toBeNull();
    const listed = block?.[1] ?? "";
    for (const control of [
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
