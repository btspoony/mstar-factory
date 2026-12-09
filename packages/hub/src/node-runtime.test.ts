import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  installNodeRuntime,
  NODE_LOCK,
  NODE_MARKER,
  NODE_RUNTIME_PIN,
  NODE_RUNTIME_TARGETS,
  nodeArchiveUrl,
  nodeRuntimeExecutable,
  nodeRuntimeRoot,
  resolveNodeTarget,
  type ArchiveFetch,
  type NodeRuntimeOptions,
  type NodeRuntimeResult,
} from "./node-runtime.ts";
import {
  archiveSource,
  digestOf,
  FIXTURE_ROOT,
  interpreterScript,
  nodeFixtureEntries,
  tarGzip,
  type TarFixtureEntry,
} from "./node-runtime-fixtures.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mstar-node-runtime-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fixture install: explicit target so the test is host-independent. */
function install(
  dir: string,
  archive: Buffer,
  extra: Partial<NodeRuntimeOptions> = {},
): Promise<NodeRuntimeResult> {
  return installNodeRuntime({
    stateDir: dir,
    platform: "darwin",
    arch: "arm64",
    expectedSha256: digestOf(archive),
    fetchArchive: archiveSource(archive).fetchArchive,
    ...extra,
  });
}

function refusal(result: NodeRuntimeResult, code: string): void {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error(`expected ${code}, got success`);
  expect(result.code).toBe(code);
}

function published(dir: string): boolean {
  return existsSync(nodeRuntimeRoot(dir));
}

describe("exact Node release manifest", () => {
  it("commits the four official 24.23.0 checksums", () => {
    expect(NODE_RUNTIME_PIN.version).toBe("24.23.0");
    expect(NODE_RUNTIME_PIN.archives).toEqual({
      "darwin-arm64": "fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6",
      "darwin-x64": "fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666",
      "linux-arm64": "bf65da170e4379961830989f2ae8e56cc537797ff836568da955ea66a267a7fd",
      "linux-x64": "87245483164e626bcc267117435d5642609c53df37a26cc51d9545cc9956b49a",
    });
    expect(NODE_RUNTIME_TARGETS).toEqual(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]);
    expect(nodeArchiveUrl("darwin-arm64")).toBe(
      "https://nodejs.org/dist/v24.23.0/node-v24.23.0-darwin-arm64.tar.gz",
    );
  });

  it("resolves only committed platform/arch pairs", () => {
    expect(resolveNodeTarget("darwin", "arm64")).toBe("darwin-arm64");
    expect(resolveNodeTarget("linux", "x64")).toBe("linux-x64");
    expect(resolveNodeTarget("win32", "x64")).toBeUndefined();
    expect(resolveNodeTarget("darwin", "ia32")).toBeUndefined();
  });
});

describe("installNodeRuntime", () => {
  it("installs a verified archive and preserves the executable mode", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));

    const result = await install(dir, archive);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("installed");
    expect(result.runtime).toEqual({
      version: "24.23.0",
      target: "darwin-arm64",
      platform: "darwin",
      arch: "arm64",
      root: nodeRuntimeRoot(dir),
      executable: nodeRuntimeExecutable(dir),
      archiveSha256: digestOf(archive),
    });
    const executable = statSync(nodeRuntimeExecutable(dir));
    expect(executable.isFile()).toBe(true);
    expect(executable.mode & 0o111).not.toBe(0);
    expect(lstatSync(nodeRuntimeRoot(dir)).isDirectory()).toBe(true);
    // A ustar name longer than 100 bytes is split across the prefix field and must still extract.
    expect(
      existsSync(
        join(
          nodeRuntimeRoot(dir),
          "lib/node_modules/example/lib/deeply/nested/path/that/exceeds/one/hundred/characters/module.js",
        ),
      ),
    ).toBe(true);
    expect(readdirSync(join(dir, "runtime"))).toEqual(["node"]);
  });

  it("reports satisfied on a repeat install without downloading again", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const fetch = archiveSource(archive);
    const options: NodeRuntimeOptions = {
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      fetchArchive: fetch.fetchArchive,
    };

    const first = await installNodeRuntime(options);
    const second = await installNodeRuntime(options);

    expect(first.ok && first.status).toBe("installed");
    expect(second.ok && second.status).toBe("satisfied");
    expect(fetch.calls()).toBe(1);
  });

  it("refuses a checksum mismatch before running candidate bytes and publishes nothing", async () => {
    const dir = tempDir();
    const marker = join(dir, "executed");
    const archive = tarGzip(nodeFixtureEntries(interpreterScript(NODE_RUNTIME_PIN.version, marker)));

    // No fixture override: the committed official digest is the one enforced.
    const result = await installNodeRuntime({
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      fetchArchive: archiveSource(archive).fetchArchive,
    });

    refusal(result, "NODE_RUNTIME_CHECKSUM_MISMATCH");
    if (result.ok) return;
    expect(result.message).toContain(NODE_RUNTIME_PIN.archives["darwin-arm64"]);
    expect(existsSync(marker)).toBe(false);
    expect(published(dir)).toBe(false);
    expect(readdirSync(join(dir, "runtime"))).toEqual([]);
  });

  it("refuses an archive whose root is not the exact build", async () => {
    const dir = tempDir();
    const archive = tarGzip([
      { name: "node-v24.23.0-linux-x64/", type: "5", mode: 0o755 },
      { name: "node-v24.23.0-linux-x64/bin/node", mode: 0o755, data: interpreterScript() },
    ]);

    refusal(await install(dir, archive), "NODE_RUNTIME_ARCHIVE_UNSAFE");
    expect(published(dir)).toBe(false);
  });

  it("refuses traversal and absolute entries without writing outside the staging root", async () => {
    const names = [`${FIXTURE_ROOT}/../evil`, "/tmp/mstar-node-evil", `${FIXTURE_ROOT}/bin/../../evil`];
    for (const name of names) {
      const dir = tempDir();
      const entries: TarFixtureEntry[] = [...nodeFixtureEntries(interpreterScript()), { name, mode: 0o755, data: "evil\n" }];

      refusal(await install(dir, tarGzip(entries)), "NODE_RUNTIME_ARCHIVE_UNSAFE");

      expect(published(dir)).toBe(false);
      expect(existsSync(join(dir, "evil"))).toBe(false);
      expect(existsSync(join(dir, "runtime", "evil"))).toBe(false);
      expect(existsSync("/tmp/mstar-node-evil")).toBe(false);
    }
  });

  it("refuses symbolic links that leave or name an absolute path outside the root", async () => {
    const links = ["../../../etc/passwd", "/etc/passwd"];
    for (const link of links) {
      const dir = tempDir();
      const entries: TarFixtureEntry[] = [
        ...nodeFixtureEntries(interpreterScript()),
        { name: `${FIXTURE_ROOT}/bin/npm`, type: "2", link },
      ];

      refusal(await install(dir, tarGzip(entries)), "NODE_RUNTIME_ARCHIVE_UNSAFE");
      expect(published(dir)).toBe(false);
    }
  });

  it("refuses hardlinks and headers that are not files, directories or links", async () => {
    for (const type of ["1", "x"] as const) {
      const dir = tempDir();
      const entries: TarFixtureEntry[] = [
        ...nodeFixtureEntries(interpreterScript()),
        { name: `${FIXTURE_ROOT}/bin/npm`, type, mode: 0o755, data: "" },
      ];

      refusal(await install(dir, tarGzip(entries)), "NODE_RUNTIME_ARCHIVE_UNSAFE");
      expect(published(dir)).toBe(false);
    }
  });

  it("refuses an archive without an executable interpreter", async () => {
    const dir = tempDir();
    const entries = nodeFixtureEntries(interpreterScript()).filter((entry) => !entry.name.endsWith("/bin/node"));

    refusal(await install(dir, tarGzip(entries)), "NODE_RUNTIME_INCOMPLETE");
    expect(published(dir)).toBe(false);
  });

  it("refuses an interpreter without an executable mode bit", async () => {
    const dir = tempDir();
    const entries = nodeFixtureEntries(interpreterScript()).map((entry) =>
      entry.name.endsWith("/bin/node") ? { ...entry, mode: 0o644 } : entry,
    );

    refusal(await install(dir, tarGzip(entries)), "NODE_RUNTIME_INCOMPLETE");
    expect(published(dir)).toBe(false);
  });

  it("refuses a candidate that reports another version", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript("v9.9.9")));

    refusal(await install(dir, archive), "NODE_RUNTIME_VERSION_MISMATCH");
    expect(published(dir)).toBe(false);
  });

  it("rebuilds a corrupt installation instead of trusting the marker", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const fetch = archiveSource(archive);
    const options: NodeRuntimeOptions = {
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      fetchArchive: fetch.fetchArchive,
    };
    const first = await installNodeRuntime(options);
    expect(first.ok).toBe(true);

    writeFileSync(join(nodeRuntimeRoot(dir), NODE_MARKER), "{}\n");
    const second = await installNodeRuntime(options);
    expect(second.ok && second.status).toBe("installed");

    writeFileSync(nodeRuntimeExecutable(dir), interpreterScript("v9.9.9"));
    const third = await installNodeRuntime(options);
    expect(third.ok && third.status).toBe("installed");
    expect(readFileSync(nodeRuntimeExecutable(dir), "utf8")).toBe(interpreterScript());
    expect(fetch.calls()).toBe(3);

    const fourth = await installNodeRuntime(options);
    expect(fourth.ok && fourth.status).toBe("satisfied");
    expect(fetch.calls()).toBe(3);
  });

  it("never executes a symlinked published executable and rebuilds it", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const first = await install(dir, archive);
    expect(first.ok).toBe(true);

    const marker = join(dir, "symlink-executed");
    const decoy = join(dir, "decoy");
    writeFileSync(decoy, interpreterScript(NODE_RUNTIME_PIN.version, marker));
    chmodSync(decoy, 0o755);
    rmSync(nodeRuntimeExecutable(dir));
    symlinkSync(decoy, nodeRuntimeExecutable(dir));

    const second = await install(dir, archive);

    expect(second.ok && second.status).toBe("installed");
    expect(existsSync(marker)).toBe(false);
    expect(lstatSync(nodeRuntimeExecutable(dir)).isSymbolicLink()).toBe(false);
    expect(lstatSync(nodeRuntimeExecutable(dir)).isFile()).toBe(true);
  });

  it("refuses a published runtime root that is a symbolic link", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "runtime"), { recursive: true });
    symlinkSync(join(dir, "elsewhere"), nodeRuntimeRoot(dir));

    refusal(await install(dir, tarGzip(nodeFixtureEntries(interpreterScript()))), "NODE_RUNTIME_PATH_UNSAFE");
  });

  it("names the supported builds instead of selecting another one", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const fetch = archiveSource(archive);

    const result = await installNodeRuntime({
      stateDir: dir,
      platform: "win32",
      arch: "x64",
      fetchArchive: fetch.fetchArchive,
    });

    refusal(result, "NODE_RUNTIME_PLATFORM_UNSUPPORTED");
    if (!result.ok) expect(result.message).toContain("darwin-arm64");
    expect(fetch.calls()).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses to start while another installer holds the lease", async () => {
    const dir = tempDir();
    const lock = join(dir, "runtime", NODE_LOCK);
    mkdirSync(join(dir, "runtime"), { recursive: true });
    writeFileSync(lock, "foreign-owner");

    refusal(await install(dir, tarGzip(nodeFixtureEntries(interpreterScript()))), "NODE_RUNTIME_BUSY");
    expect(readFileSync(lock, "utf8")).toBe("foreign-owner");
    expect(published(dir)).toBe(false);
  });

  it("cancels mid-download and removes its staging", async () => {
    const dir = tempDir();
    const controller = new AbortController();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const fetchArchive: ArchiveFetch = async () =>
      (async function* () {
        yield archive.subarray(0, 16);
        controller.abort();
        yield archive.subarray(16);
      })();

    const result = await installNodeRuntime({
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      fetchArchive,
      signal: controller.signal,
    });

    refusal(result, "NODE_RUNTIME_CANCELLED");
    expect(published(dir)).toBe(false);
    expect(readdirSync(join(dir, "runtime"))).toEqual([]);
  });

  it("reports the paths a failed cleanup could not remove", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const denied = (path: string): void => {
      if (path.includes(".node-staging-") || path.endsWith(NODE_LOCK)) throw new Error("denied");
      rmSync(path, { recursive: true, force: true });
    };

    const result = await install(dir, archive, { remove: denied });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cleanup?.some((path) => path.includes(".node-staging-"))).toBe(true);
  });

  it("reports a publish failure and cleans its staging", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));

    const result = await install(dir, archive, {
      rename: () => {
        throw new Error("rename denied");
      },
    });

    refusal(result, "NODE_RUNTIME_PUBLISH_FAILED");
    expect(published(dir)).toBe(false);
    expect(readdirSync(join(dir, "runtime"))).toEqual([]);
  });
});
