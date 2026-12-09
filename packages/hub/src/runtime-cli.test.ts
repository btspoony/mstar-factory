import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cli } from "./cli.ts";
import { installNodeRuntime, NODE_RELEASES_DIR, NODE_RUNTIME_PIN } from "./node-runtime.ts";
import { archiveSource, digestOf, interpreterScript, nodeFixtureEntries, tarGzip } from "./node-runtime-fixtures.ts";
import { runtimeInstallCommand, type RuntimeInstallSeams } from "./runtime/install-cli.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mstar-runtime-cli-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function run(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  seams: Omit<RuntimeInstallSeams, "env"> = {},
): Promise<{ code: number; text: string }> {
  const chunks: string[] = [];
  const code = await runtimeInstallCommand(argv, (text) => chunks.push(text), { env, ...seams });
  return { code, text: chunks.join("") };
}

function fixture(): { archive: Buffer; seams: Omit<RuntimeInstallSeams, "env">; calls: () => number } {
  const script = interpreterScript();
  const archive = tarGzip(nodeFixtureEntries(script));
  const source = archiveSource(archive);
  return {
    archive,
    seams: {
      // The fixture interpreter is a shell script, so its synthetic digest stands in for the committed
      // `<target>.node` value the installer now enforces; the real production default is unchanged.
      install: (options) =>
        installNodeRuntime({ ...options, expectedExecutableSha256: digestOf(Buffer.from(script)) }),
      fetchArchive: source.fetchArchive,
      expectedSha256: digestOf(archive),
      platform: "darwin",
      arch: "arm64",
    },
    calls: source.calls,
  };
}

describe("runtimeInstallCommand", () => {
  it("prints its own usage", async () => {
    const { code, text } = await run(["--help"], {});

    expect(code).toBe(0);
    expect(text).toContain("usage: hub runtime install [--json]");
  });

  it("refuses an unexpected argument without echoing it", async () => {
    const { code, text } = await run(["--secret-token"], {});

    expect(code).toBe(2);
    expect(text).not.toContain("--secret-token");
    expect(text).toContain("usage: hub runtime install");
  });

  it("refuses a missing state directory as a named error", async () => {
    const { code, text } = await run(["--json"], {});

    expect(code).toBe(1);
    expect(JSON.parse(text)).toEqual({
      error: { code: "HUB_STATE_DIR_INVALID", message: expect.any(String), details: {} },
    });
  });

  it("installs through the commands and reports only owned runtime facts", async () => {
    const dir = tempDir();
    const { archive, seams, calls } = fixture();
    const env = { MSTAR_HUB_STATE_DIR: dir };

    const first = await run(["--json"], env, seams);
    const second = await run([], env, seams);

    expect(first.code).toBe(0);
    // The report is the verified release, not the retargetable `runtime/node` selector.
    const release = realpathSync(
      join(dir, "runtime", NODE_RELEASES_DIR, `${NODE_RUNTIME_PIN.version}-${digestOf(archive)}`),
    );
    const executable = join(release, "bin", "node");
    expect(JSON.parse(first.text)).toEqual({
      status: "installed",
      runtime: {
        version: NODE_RUNTIME_PIN.version,
        target: "darwin-arm64",
        platform: "darwin",
        arch: "arm64",
        root: release,
        executable,
        archiveSha256: digestOf(archive),
      },
    });
    expect(second.code).toBe(0);
    expect(second.text).toContain(`node runtime satisfied: v${NODE_RUNTIME_PIN.version} darwin-arm64`);
    expect(second.text).toContain(`executable ${executable}`);
    expect(second.text).toContain(`archive sha256 ${digestOf(archive)}`);
    expect(calls()).toBe(1);
  });

  it("reports preserved recovery paths on success", async () => {
    const dir = tempDir();
    const { seams } = fixture();
    const env = { MSTAR_HUB_STATE_DIR: dir };
    expect((await run(["--json"], env, seams)).code).toBe(0);

    const recovery = join(dir, "runtime", "node.old-7");
    mkdirSync(recovery);

    const second = await run(["--json"], env, seams);
    expect(second.code).toBe(0);
    expect(JSON.parse(second.text).recovery).toEqual([recovery]);
  });

  it("prints an initial download failure as a named refusal", async () => {
    const dir = tempDir();
    const seams = {
      platform: "darwin" as const,
      arch: "arm64",
      fetchArchive: async (): Promise<AsyncIterable<Uint8Array>> => {
        throw new Error("getaddrinfo ENOTFOUND nodejs.org");
      },
    };

    const json = await run(["--json"], { MSTAR_HUB_STATE_DIR: dir }, seams);
    expect(json.code).toBe(1);
    const body = JSON.parse(json.text) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("NODE_RUNTIME_DOWNLOAD_FAILED");
    expect(body.error.message).toContain("ENOTFOUND");

    const human = await run([], { MSTAR_HUB_STATE_DIR: dir }, seams);
    expect(human.code).toBe(1);
    expect(human.text).toContain("NODE_RUNTIME_DOWNLOAD_FAILED:");
  });

  it("prints a named checksum refusal as JSON or human text", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const source = archiveSource(archive);
    // No fixture digest: the committed official value is enforced, so this fixture must be refused.
    const seams = { fetchArchive: source.fetchArchive, platform: "darwin" as const, arch: "arm64" };

    const json = await run(["--json"], { MSTAR_HUB_STATE_DIR: dir }, seams);
    expect(json.code).toBe(1);
    const body = JSON.parse(json.text) as { error: { code: string; message: string; details: unknown } };
    expect(body.error.code).toBe("NODE_RUNTIME_CHECKSUM_MISMATCH");
    expect(body.error.message).toContain(NODE_RUNTIME_PIN.archives["darwin-arm64"]);
    // The staged tree is preserved and reported; only the archive this run created is gone.
    expect(body.error.details).toEqual({
      recovery: [expect.stringContaining(".node-staging-")],
    });

    const human = await run([], { MSTAR_HUB_STATE_DIR: dir }, seams);
    expect(human.code).toBe(1);
    expect(human.text).toMatch(/^NODE_RUNTIME_CHECKSUM_MISMATCH: expected [0-9a-f]{64}, downloaded [0-9a-f]{64}\n/);
    expect(human.text).toContain("recovery: ");
  });
});

describe("hub cli wiring", () => {
  it("dispatches `hub runtime install --help`", async () => {
    const chunks: string[] = [];
    const code = await cli(["runtime", "install", "--help"], (text) => chunks.push(text));

    expect(code).toBe(0);
    expect(chunks.join("")).toContain("usage: hub runtime install [--json]");
  });

  it("refuses the command without a state directory", async () => {
    const saved = process.env.MSTAR_HUB_STATE_DIR;
    delete process.env.MSTAR_HUB_STATE_DIR;
    try {
      const chunks: string[] = [];
      const code = await cli(["runtime", "install", "--json"], (text) => chunks.push(text));
      expect(code).toBe(1);
      expect(JSON.parse(chunks.join(""))).toMatchObject({ error: { code: "HUB_STATE_DIR_INVALID" } });
    } finally {
      if (saved !== undefined) process.env.MSTAR_HUB_STATE_DIR = saved;
    }
  });
});
