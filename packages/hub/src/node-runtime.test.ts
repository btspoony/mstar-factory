import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  installNodeRuntime,
  NODE_MARKER,
  NODE_RUNTIME_LEASE_PORT,
  NODE_RELEASES_DIR,
  NODE_RUNTIME_PIN,
  NODE_STAGING_PREFIX,
  NODE_SWITCH_PREFIX,
  NODE_RUNTIME_TARGETS,
  nodeArchiveUrl,
  nodeRuntimeExecutable,
  nodeRuntimeRoot,
  parseReleaseManifest,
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
import { openArchiveStream } from "./runtime/node-archive.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mstar-node-runtime-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * The fixture interpreter's synthetic digest: it stands in for the committed `<target>.node` value,
 * which the installer enforces for every staged and reused `bin/node`.
 */
const FIXTURE_EXECUTABLE = digestOf(Buffer.from(interpreterScript()));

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
    expectedExecutableSha256: FIXTURE_EXECUTABLE,
    openArchive: openArchiveStream,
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

function releasesDir(dir: string): string {
  return join(dir, "runtime", NODE_RELEASES_DIR);
}

/** A further build for the same target: same interpreter, one extra file, so its digest differs. */
function variantArchive(name: string): Buffer {
  return tarGzip([...nodeFixtureEntries(interpreterScript()), { name: `${FIXTURE_ROOT}/${name}`, mode: 0o644, data: `${name}\n` }]);
}

/** The release directory one archive digest publishes under, canonical generation. */
function releasePath(dir: string, archive: Buffer): string {
  return join(releasesDir(dir), `${NODE_RUNTIME_PIN.version}-${digestOf(archive)}`);
}

const BUNDLED_NPM = "lib/node_modules/npm/bin/npm-cli.js";

/**
 * A complete, self-consistent later generation of one release whose interpreter records any run, so
 * a probe of it is observable. Only the installer's selection rule can keep it from running.
 */
function decoyGeneration(selected: string, generation: number, archiveSha256: string, executed: string): string {
  const decoy = `${selected}-g${generation}`;
  cpSync(selected, decoy, { recursive: true });
  const script = interpreterScript(NODE_RUNTIME_PIN.version, executed);
  writeFileSync(join(decoy, "bin", "node"), script);
  chmodSync(join(decoy, "bin", "node"), 0o755);
  writeFileSync(
    join(decoy, NODE_MARKER),
    `${JSON.stringify({
      version: NODE_RUNTIME_PIN.version,
      target: "darwin-arm64",
      archiveSha256,
      executableSha256: digestOf(Buffer.from(script)),
    })}\n`,
  );
  return decoy;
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
    // The official `bin/node` digest inside each archive, so the launcher can refuse to execute an
    // extracted interpreter that is not the committed build.
    expect(NODE_RUNTIME_PIN.executables).toEqual({
      "darwin-arm64": "894ae01870116658d6b7e55b0af48100b27f2929cd42a9da3b75be23efa7197e",
      "darwin-x64": "7281c6e841c1528b6cb17b0af38f7dde3ebf28ea2f561c11237fb843ac6d7331",
      "linux-arm64": "ebaf02f4cae1bc12b64920702fb2eb6691d96345438f4732505d6c0105c52580",
      "linux-x64": "20cde0b1c49e2e26eb1807a4db216f18b015dd4c94e7a04fcab6b1bbaed35ec7",
    });
    expect(NODE_RUNTIME_TARGETS).toEqual(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]);
    expect(nodeArchiveUrl("darwin-arm64")).toBe(
      "https://nodejs.org/dist/v24.23.0/node-v24.23.0-darwin-arm64.tar.gz",
    );
  });

  it("refuses a manifest with a malformed, repeated or missing entry", () => {
    const valid = readFileSync(new URL("./node-runtime-release.txt", import.meta.url), "utf8");
    expect(parseReleaseManifest(valid).archives).toEqual(NODE_RUNTIME_PIN.archives);

    expect(() => parseReleaseManifest(valid.replace("version 24.23.0\n", ""), "manifest")).toThrow("no version line");
    expect(() => parseReleaseManifest(`${valid}darwin-arm64 ${"0".repeat(64)}\n`, "manifest")).toThrow("second line for darwin-arm64");
    expect(() => parseReleaseManifest(`${valid}${"plan9-x64"} ${"0".repeat(64)}\n`, "manifest")).toThrow("not a committed target");
    expect(() => parseReleaseManifest(valid.replace(/^linux-x64 .*$/m, `linux-x64 ${"Z".repeat(64)}`), "manifest")).toThrow(
      "not 64 lowercase hex characters",
    );
    expect(() => parseReleaseManifest(valid.replace(/^darwin-x64 .*\n/m, ""), "manifest")).toThrow("no line for darwin-x64");
    expect(() => parseReleaseManifest(valid.replace(/^linux-arm64\.node .*\n/m, ""), "manifest")).toThrow(
      "no line for linux-arm64.node",
    );
    expect(() =>
      parseReleaseManifest(`${valid}plan9-x64.node ${"0".repeat(64)}\n`, "manifest"),
    ).toThrow('"plan9-x64" is not a committed target');
    expect(() => parseReleaseManifest(valid.replace("version 24.23.0", "version 24.23"), "manifest")).toThrow("not an x.y.z version");
  });

  it("resolves only committed platform/arch pairs", () => {
    expect(resolveNodeTarget("darwin", "arm64")).toBe("darwin-arm64");
    expect(resolveNodeTarget("linux", "x64")).toBe("linux-x64");
    expect(resolveNodeTarget("win32", "x64")).toBeUndefined();
    expect(resolveNodeTarget("darwin", "ia32")).toBeUndefined();
  });
});

describe("installNodeRuntime", () => {
  it("installs a verified release and selects it through the owned current link", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));

    const result = await install(dir, archive);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status).toBe("installed");
    expect(result.recovery).toBeUndefined();
    expect(result.cleanup).toBeUndefined();
    expect(result.runtime).toEqual({
      version: "24.23.0",
      target: "darwin-arm64",
      platform: "darwin",
      arch: "arm64",
      root: realpathSync(releasePath(dir, archive)),
      executable: join(realpathSync(releasePath(dir, archive)), "bin", "node"),
      archiveSha256: digestOf(archive),
    });
    // The identity is the verified release, not the retargetable public selector.
    expect(result.runtime.root).not.toBe(nodeRuntimeRoot(dir));
    const current = lstatSync(nodeRuntimeRoot(dir));
    expect(current.isSymbolicLink()).toBe(true);
    expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(join(NODE_RELEASES_DIR, `24.23.0-${digestOf(archive)}`));

    const executable = statSync(nodeRuntimeExecutable(dir));
    expect(executable.isFile()).toBe(true);
    expect(executable.mode & 0o111).not.toBe(0);
    // A ustar name longer than 100 bytes is split across the prefix field and must still extract.
    expect(
      existsSync(
        join(
          nodeRuntimeRoot(dir),
          "lib/node_modules/example/lib/deeply/nested/path/that/exceeds/one/hundred/characters/module.js",
        ),
      ),
    ).toBe(true);
    expect(readdirSync(join(dir, "runtime"))).toEqual(["node", "releases"]);
    expect(readdirSync(releasesDir(dir))).toEqual([`24.23.0-${digestOf(archive)}`]);
    expect(execFileSync(nodeRuntimeExecutable(dir), ["--version"], { encoding: "utf8" }).trim()).toBe(
      `v${NODE_RUNTIME_PIN.version}`,
    );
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
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: fetch.fetchArchive,
    };

    const first = await installNodeRuntime(options);
    const second = await installNodeRuntime(options);

    // The fixture interpreter digest is the explicit override; the same selection is still satisfied.
    expect(first.ok && first.status).toBe("installed");
    expect(second.ok && second.status).toBe("satisfied");
    expect(fetch.calls()).toBe(1);
    // The satisfied identity is the verified release, not the selector.
    if (!second.ok) return;
    expect(second.runtime.root).toBe(realpathSync(releasePath(dir, archive)));
  });

  it("reuses only the selected release however many generations are preserved", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const fetch = archiveSource(archive);
    const options: NodeRuntimeOptions = {
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: fetch.fetchArchive,
    };
    expect((await installNodeRuntime(options)).ok).toBe(true);
    const selected = releasePath(dir, archive);
    const executed = join(dir, "generation-executed");
    const decoy = decoyGeneration(selected, 1, digestOf(archive), executed);

    const again = await installNodeRuntime(options);

    expect(again.ok && again.status).toBe("satisfied");
    expect(fetch.calls()).toBe(1);
    // The healthy selection is one hash and one probe; the later generation is never executed, even
    // though it would also report the exact version.
    expect(existsSync(executed)).toBe(false);
    if (!again.ok) return;
    expect(again.recovery).toEqual([decoy]);
    expect(again.runtime.root).toBe(realpathSync(selected));
  });

  it("never executes a preserved generation when the selection is incomplete", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    expect((await install(dir, archive)).ok).toBe(true);
    const selected = releasePath(dir, archive);
    const executed = join(dir, "generation-executed");
    const decoy = decoyGeneration(selected, 1, digestOf(archive), executed);
    // The selection is incomplete while the later generation is intact and self-consistent.
    writeFileSync(join(selected, NODE_MARKER), "{}\n");

    const fetch = archiveSource(archive);
    const result = await installNodeRuntime({
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: fetch.fetchArchive,
    });

    expect(result.ok && result.status).toBe("installed");
    // The rebuild downloads the verified archive; the intact unselected generation is never probed.
    expect(fetch.calls()).toBe(1);
    expect(existsSync(executed)).toBe(false);
    const name = `${NODE_RUNTIME_PIN.version}-${digestOf(archive)}`;
    expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(join(NODE_RELEASES_DIR, `${name}-g2`));
    if (!result.ok) return;
    expect(result.runtime.root).toBe(realpathSync(join(releasesDir(dir), `${name}-g2`)));
    expect(result.recovery).toEqual(expect.arrayContaining([selected, decoy]));
  });

  it("rebuilds a selection whose recorded interpreter is not the committed one", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    expect((await install(dir, archive)).ok).toBe(true);
    const selected = releasePath(dir, archive);
    const executed = join(dir, "selection-executed");
    const forged = interpreterScript(NODE_RUNTIME_PIN.version, executed);
    writeFileSync(join(selected, "bin", "node"), forged);
    chmodSync(join(selected, "bin", "node"), 0o755);
    // The marker and the file agree with each other, but not with the committed interpreter.
    writeFileSync(
      join(selected, NODE_MARKER),
      `${JSON.stringify({
        version: NODE_RUNTIME_PIN.version,
        target: "darwin-arm64",
        archiveSha256: digestOf(archive),
        executableSha256: digestOf(Buffer.from(forged)),
      })}\n`,
    );

    const fetch = archiveSource(archive);
    const result = await installNodeRuntime({
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: fetch.fetchArchive,
    });

    // Never satisfied: the recorded digest is not the committed one, so the archive rebuilds the
    // selection and the forged interpreter is never probed.
    expect(result.ok && result.status).toBe("installed");
    expect(fetch.calls()).toBe(1);
    expect(existsSync(executed)).toBe(false);
    const name = `${NODE_RUNTIME_PIN.version}-${digestOf(archive)}`;
    expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(join(NODE_RELEASES_DIR, `${name}-g1`));
    if (!result.ok) return;
    expect(result.recovery).toContain(selected);
  });

  it("rebuilds without probing the selected release when reuse is disabled", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    expect((await install(dir, archive)).ok).toBe(true);
    const selected = releasePath(dir, archive);
    const executed = join(dir, "selection-executed");
    // A self-consistent selection whose interpreter prints the pin and marks its own execution: the
    // forced path must not read or probe it, and the committed digest still governs the staged build.
    const script = interpreterScript(NODE_RUNTIME_PIN.version, executed);
    writeFileSync(join(selected, "bin", "node"), script);
    chmodSync(join(selected, "bin", "node"), 0o755);
    writeFileSync(
      join(selected, NODE_MARKER),
      `${JSON.stringify({
        version: NODE_RUNTIME_PIN.version,
        target: "darwin-arm64",
        archiveSha256: digestOf(archive),
        executableSha256: digestOf(Buffer.from(script)),
      })}\n`,
    );

    const fetch = archiveSource(archive);
    const result = await installNodeRuntime({
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: fetch.fetchArchive,
      reuse: false,
    });

    // The rejected selection is never probed; the verified archive publishes a new generation.
    expect(result.ok && result.status).toBe("installed");
    expect(fetch.calls()).toBe(1);
    expect(existsSync(executed)).toBe(false);
    const name = `${NODE_RUNTIME_PIN.version}-${digestOf(archive)}`;
    expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(join(NODE_RELEASES_DIR, `${name}-g1`));
    if (!result.ok) return;
    expect(result.recovery).toContain(selected);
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
      openArchive: openArchiveStream,
      fetchArchive: archiveSource(archive).fetchArchive,
    });

    refusal(result, "NODE_RUNTIME_CHECKSUM_MISMATCH");
    if (result.ok) return;
    expect(result.message).toContain(NODE_RUNTIME_PIN.archives["darwin-arm64"]);
    expect(existsSync(marker)).toBe(false);
    expect(published(dir)).toBe(false);
    // Only the archive this run created is gone; the staged tree is preserved and named.
    const [staged] = readdirSync(releasesDir(dir));
    expect(staged?.startsWith(NODE_STAGING_PREFIX)).toBe(true);
    expect(result.recovery).toEqual([join(releasesDir(dir), staged!)]);
  });

  it("refuses a staged interpreter that is not the committed executable", async () => {
    const dir = tempDir();
    const executed = join(dir, "staged-executed");
    const script = interpreterScript(NODE_RUNTIME_PIN.version, executed);
    const archive = tarGzip(nodeFixtureEntries(script));
    const fetch = archiveSource(archive);

    // The archive digest is accepted; only the interpreter commitment differs from the committed one.
    const result = await installNodeRuntime({
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: fetch.fetchArchive,
    });

    refusal(result, "NODE_RUNTIME_EXECUTABLE_MISMATCH");
    if (!result.ok) {
      expect(result.message).toContain(FIXTURE_EXECUTABLE);
      expect(result.message).toContain(digestOf(Buffer.from(script)));
    }
    // The candidate never ran, nothing was published, and the staged tree is preserved and named.
    expect(existsSync(executed)).toBe(false);
    expect(published(dir)).toBe(false);
    const [staged] = readdirSync(releasesDir(dir));
    expect(staged?.startsWith(NODE_STAGING_PREFIX)).toBe(true);
    expect(result.recovery).toEqual([join(releasesDir(dir), staged!)]);
    // The refusal released the fixed-port lease.
    const later = await install(tempDir(), tarGzip(nodeFixtureEntries(interpreterScript())));
    expect(later.ok).toBe(true);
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

  it("refuses a composed link chain that resolves outside the root", async () => {
    const dir = tempDir();
    // Each link is lexically contained; together they resolve `escape` to the root's parent.
    const entries: TarFixtureEntry[] = [
      ...nodeFixtureEntries(interpreterScript()),
      { name: `${FIXTURE_ROOT}/a`, type: "2", link: "." },
      { name: `${FIXTURE_ROOT}/escape`, type: "2", link: "a/../outside" },
    ];

    refusal(await install(dir, tarGzip(entries)), "NODE_RUNTIME_ARCHIVE_UNSAFE");
    expect(published(dir)).toBe(false);
    expect(existsSync(join(dir, "runtime", "outside"))).toBe(false);
    expect(existsSync(join(dir, "outside"))).toBe(false);
  });

  it("refuses a link cycle", async () => {
    const dir = tempDir();
    const entries: TarFixtureEntry[] = [
      ...nodeFixtureEntries(interpreterScript()),
      { name: `${FIXTURE_ROOT}/x`, type: "2", link: "y" },
      { name: `${FIXTURE_ROOT}/y`, type: "2", link: "x" },
    ];

    refusal(await install(dir, tarGzip(entries)), "NODE_RUNTIME_ARCHIVE_UNSAFE");
    expect(published(dir)).toBe(false);
  });

  it("publishes a forward link whose resolved target stays inside the root", async () => {
    const dir = tempDir();
    const entries: TarFixtureEntry[] = [
      // The link appears before the file it names: the graph, not archive order, decides.
      { name: `${FIXTURE_ROOT}/bin/version-link`, type: "2", link: "../LICENSE" },
      ...nodeFixtureEntries(interpreterScript()),
    ];

    const result = await install(dir, tarGzip(entries));

    expect(result.ok).toBe(true);
    const link = join(nodeRuntimeRoot(dir), "bin", "version-link");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(realpathSync(link).startsWith(realpathSync(nodeRuntimeRoot(dir)))).toBe(true);
    expect(readFileSync(link, "utf8")).toBe("fixture license\n");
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

  it("refuses a staged release without a contained regular bundled npm", async () => {
    const withoutNpm = nodeFixtureEntries(interpreterScript()).filter((entry) => !entry.name.endsWith(BUNDLED_NPM));
    const missingDir = tempDir();
    refusal(await install(missingDir, tarGzip(withoutNpm)), "NODE_RUNTIME_INCOMPLETE");
    expect(published(missingDir)).toBe(false);

    // A contained link is a valid archive entry but not the regular file onboarding executes.
    const linked = nodeFixtureEntries(interpreterScript()).filter((entry) => !entry.name.endsWith(BUNDLED_NPM));
    const linkedDir = tempDir();
    const entries: TarFixtureEntry[] = [
      ...linked,
      { name: `${FIXTURE_ROOT}/${BUNDLED_NPM}`, type: "2", link: "../../../../LICENSE" },
    ];
    refusal(await install(linkedDir, tarGzip(entries)), "NODE_RUNTIME_INCOMPLETE");
    expect(published(linkedDir)).toBe(false);
  });

  it("rebuilds a selected release that lost its bundled npm", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    expect((await install(dir, archive)).ok).toBe(true);
    const selected = releasePath(dir, archive);
    unlinkSync(join(selected, BUNDLED_NPM));

    const fetch = archiveSource(archive);
    const result = await installNodeRuntime({
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: fetch.fetchArchive,
    });

    // An intact interpreter alone must not report an un-onboardable release satisfied.
    expect(result.ok && result.status).toBe("installed");
    expect(fetch.calls()).toBe(1);
    const name = `${NODE_RUNTIME_PIN.version}-${digestOf(archive)}`;
    expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(join(NODE_RELEASES_DIR, `${name}-g1`));
    expect(existsSync(join(releasesDir(dir), `${name}-g1`, BUNDLED_NPM))).toBe(true);
    if (!result.ok) return;
    expect(result.recovery).toContain(selected);
  });

  it("rebuilds a selection whose npm or executable parent is not a directory", async () => {
    const damage: readonly ((release: string) => void)[] = [
      (release) => {
        const npm = join(release, "lib", "node_modules", "npm");
        rmSync(npm, { recursive: true });
        writeFileSync(npm, "keep\n");
      },
      (release) => {
        const bin = join(release, "bin");
        rmSync(bin, { recursive: true });
        writeFileSync(bin, "keep\n");
      },
    ];
    for (const breakIt of damage) {
      const dir = tempDir();
      const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
      expect((await install(dir, archive)).ok).toBe(true);
      const selected = releasePath(dir, archive);
      breakIt(selected);

      const fetch = archiveSource(archive);
      const result = await installNodeRuntime({
        stateDir: dir,
        platform: "darwin",
        arch: "arm64",
        expectedSha256: digestOf(archive),
        expectedExecutableSha256: FIXTURE_EXECUTABLE,
        openArchive: openArchiveStream,
        fetchArchive: fetch.fetchArchive,
      });

      // A non-directory component means the entry is unusable, not that the install failed.
      expect(result.ok && result.status).toBe("installed");
      expect(fetch.calls()).toBe(1);
      const name = `${NODE_RUNTIME_PIN.version}-${digestOf(archive)}`;
      expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(join(NODE_RELEASES_DIR, `${name}-g1`));
      if (!result.ok) return;
      expect(result.recovery).toContain(selected);
    }
  });

  it("refuses a candidate that reports another version", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript("v9.9.9")));

    refusal(
      await install(dir, archive, {
        expectedExecutableSha256: digestOf(Buffer.from(interpreterScript("v9.9.9"))),
      }),
      "NODE_RUNTIME_VERSION_MISMATCH",
    );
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
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: fetch.fetchArchive,
    };
    const first = await installNodeRuntime(options);
    expect(first.ok).toBe(true);

    writeFileSync(join(nodeRuntimeRoot(dir), NODE_MARKER), "{}\n");
    const second = await installNodeRuntime(options);
    expect(second.ok && second.status).toBe("installed");

    // A rewritten interpreter is rebuilt, and the rebuilt one reports the exact version.
    writeFileSync(nodeRuntimeExecutable(dir), interpreterScript("v9.9.9"));
    const third = await installNodeRuntime(options);
    expect(third.ok && third.status).toBe("installed");
    expect(execFileSync(nodeRuntimeExecutable(dir), ["--version"], { encoding: "utf8" }).trim()).toBe(
      `v${NODE_RUNTIME_PIN.version}`,
    );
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

  it("replaces a foreign current link without following it", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "runtime"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "elsewhere"));
    symlinkSync(join(dir, "elsewhere"), nodeRuntimeRoot(dir));
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));

    const result = await install(dir, archive);

    expect(result.ok && result.status).toBe("installed");
    expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(join(NODE_RELEASES_DIR, `24.23.0-${digestOf(archive)}`));
    expect(readdirSync(join(dir, "elsewhere"))).toEqual([]);
  });

  it("refuses and preserves a non-link at the public path", async () => {
    const dir = tempDir();
    mkdirSync(nodeRuntimeRoot(dir), { recursive: true });
    writeFileSync(join(nodeRuntimeRoot(dir), "keep.txt"), "keep\n");
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));

    const result = await install(dir, archive);

    refusal(result, "NODE_RUNTIME_PATH_UNSAFE");
    if (!result.ok) expect(result.recovery).toEqual([nodeRuntimeRoot(dir)]);
    expect(readFileSync(join(nodeRuntimeRoot(dir), "keep.txt"), "utf8")).toBe("keep\n");
  });

  it("reports preserved switch residue beside an unsafe current entry", async () => {
    const dir = tempDir();
    const runtimeParent = join(dir, "runtime");
    mkdirSync(nodeRuntimeRoot(dir), { recursive: true });
    writeFileSync(join(nodeRuntimeRoot(dir), "keep.txt"), "keep\n");
    const residue = join(runtimeParent, `${NODE_SWITCH_PREFIX}999999-crashed`);
    writeFileSync(residue, "keep\n");

    const result = await install(dir, tarGzip(nodeFixtureEntries(interpreterScript())));

    refusal(result, "NODE_RUNTIME_PATH_UNSAFE");
    if (result.ok) return;
    // The early refusal still carries the complete recovery inventory, and nothing is removed.
    expect(result.recovery).toEqual(expect.arrayContaining([nodeRuntimeRoot(dir), residue]));
    expect(readFileSync(residue, "utf8")).toBe("keep\n");
  });

  it("refuses a symlinked runtime or releases parent", async () => {
    const symlinkedRuntime = tempDir();
    mkdirSync(join(symlinkedRuntime, "elsewhere"));
    symlinkSync(join(symlinkedRuntime, "elsewhere"), join(symlinkedRuntime, "runtime"));
    refusal(await install(symlinkedRuntime, tarGzip(nodeFixtureEntries(interpreterScript()))), "NODE_RUNTIME_PATH_UNSAFE");

    const symlinkedReleases = tempDir();
    mkdirSync(join(symlinkedReleases, "runtime"), { recursive: true, mode: 0o700 });
    mkdirSync(join(symlinkedReleases, "elsewhere"));
    symlinkSync(join(symlinkedReleases, "elsewhere"), releasesDir(symlinkedReleases));
    refusal(await install(symlinkedReleases, tarGzip(nodeFixtureEntries(interpreterScript()))), "NODE_RUNTIME_PATH_UNSAFE");
  });

  it("normalizes an equivalent state path spelling before touching the filesystem", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));

    const result = await installNodeRuntime({
      // The lexical `nested/..` segment names the same directory and must never be created.
      stateDir: `${dir}/./nested/..`,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: archiveSource(archive).fetchArchive,
    });

    expect(result.ok).toBe(true);
    expect(existsSync(join(dir, "nested"))).toBe(false);
    expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(
      join(NODE_RELEASES_DIR, `${NODE_RUNTIME_PIN.version}-${digestOf(archive)}`),
    );
    if (!result.ok) return;
    expect(result.runtime.root).toBe(realpathSync(releasePath(dir, archive)));
  });

  it("refuses the filesystem root as the state directory", async () => {
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const fetch = archiveSource(archive);

    const result = await installNodeRuntime({
      // `/tmp/..` normalizes to the filesystem root without any filesystem access.
      stateDir: "/tmp/..",
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: fetch.fetchArchive,
    });

    refusal(result, "NODE_RUNTIME_PATH_UNSAFE");
    if (!result.ok) expect(result.message).toContain("filesystem root");
    expect(fetch.calls()).toBe(0);
    // The refusal happened under the lease, which is free for the next install.
    const later = await install(tempDir(), archive);
    expect(later.ok).toBe(true);
  });

  it("tightens the owned parents to 0700", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "runtime"), { recursive: true });
    chmodSync(join(dir, "runtime"), 0o777);

    const result = await install(dir, tarGzip(nodeFixtureEntries(interpreterScript())));

    expect(result.ok).toBe(true);
    expect(statSync(join(dir, "runtime")).mode & 0o777).toBe(0o700);
    expect(statSync(releasesDir(dir)).mode & 0o777).toBe(0o700);
  });

  it("extracts the verified descriptor even when the archive pathname is replaced", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));

    const result = await install(dir, archive, {
      afterVerified: (archivePath) => {
        // A different inode under the verified path must not change the bytes extraction consumes.
        const decoy = join(dir, "decoy.tar.gz");
        writeFileSync(decoy, tarGzip(nodeFixtureEntries(interpreterScript("v9.9.9"))));
        renameSync(decoy, archivePath);
      },
    });

    expect(result.ok && result.status).toBe("installed");
    expect(execFileSync(nodeRuntimeExecutable(dir), ["--version"], { encoding: "utf8" }).trim()).toBe(
      `v${NODE_RUNTIME_PIN.version}`,
    );
  });

  it("refuses a releases parent replaced while the install is in flight", async () => {
    const dir = tempDir();
    const decoy = join(dir, "decoy-releases");
    mkdirSync(decoy);
    let decoyStaging: string | undefined;

    const result = await install(dir, tarGzip(nodeFixtureEntries(interpreterScript())), {
      afterVerified: (archivePath) => {
        // User data at the exact names a pathname-based cleanup would reach through the new parent.
        const stagingName = archivePath.slice(releasesDir(dir).length + 1, -".tar.gz".length);
        decoyStaging = join(decoy, stagingName);
        mkdirSync(decoyStaging, { mode: 0o700 });
        writeFileSync(join(decoyStaging, "recovery.txt"), "keep\n");
        writeFileSync(join(decoy, `${stagingName}.tar.gz`), "keep\n");
        renameSync(releasesDir(dir), join(dir, "releases-original"));
        symlinkSync(decoy, releasesDir(dir));
      },
    });

    refusal(result, "NODE_RUNTIME_PATH_UNSAFE");
    expect(published(dir)).toBe(false);
    if (decoyStaging === undefined) throw new Error("the replacement hook did not run");
    const replacementStaging = decoyStaging;
    expect(readFileSync(join(replacementStaging, "recovery.txt"), "utf8")).toBe("keep\n");
    expect(readFileSync(`${replacementStaging}.tar.gz`, "utf8")).toBe("keep\n");
    // The untrusted pathname is reported for recovery instead of being removed.
    const stagingName = replacementStaging.split("/").at(-1)!;
    if (!result.ok) expect(result.recovery?.some((path) => path.endsWith(stagingName))).toBe(true);
  });

  it("fails closed when a failed switch finds a replaced runtime parent", async () => {
    const dir = tempDir();
    const runtimeParent = join(dir, "runtime");
    let userData: string | undefined;
    const result = await install(dir, tarGzip(nodeFixtureEntries(interpreterScript())), {
      rename: async (from, to) => {
        if (to !== nodeRuntimeRoot(dir)) {
          renameSync(from, to);
          return;
        }
        const tempName = readdirSync(runtimeParent).find((name) => name.startsWith(NODE_SWITCH_PREFIX));
        if (tempName === undefined) throw new Error("the switch left no temporary link");
        // The temporary link is in the original parent; the replacement holds user data at its name.
        renameSync(runtimeParent, join(dir, "runtime-original"));
        mkdirSync(runtimeParent, { mode: 0o700 });
        userData = join(runtimeParent, tempName);
        writeFileSync(userData, "keep\n");
        throw new Error("switch denied after the parent moved");
      },
    });

    refusal(result, "NODE_RUNTIME_PATH_UNSAFE");
    if (result.ok) return;
    if (userData === undefined) throw new Error("the replacement hook did not run");
    expect(readFileSync(userData, "utf8")).toBe("keep\n");
    expect(result.recovery).toContain(userData);
  });

  it("preserves a temporary switch entry replaced while the rename fails", async () => {
    const dir = tempDir();
    let replacement: string | undefined;
    const result = await install(dir, tarGzip(nodeFixtureEntries(interpreterScript())), {
      rename: async (from, to) => {
        if (to !== nodeRuntimeRoot(dir)) {
          renameSync(from, to);
          return;
        }
        // The parent stays anchored; only the temporary entry changes owner while the rename pends.
        rmSync(from, { force: true });
        writeFileSync(from, "keep\n");
        replacement = from;
        throw new Error("switch denied");
      },
    });

    refusal(result, "NODE_RUNTIME_PUBLISH_FAILED");
    if (result.ok) return;
    if (replacement === undefined) throw new Error("the replacement hook did not run");
    expect(readFileSync(replacement, "utf8")).toBe("keep\n");
    // Unproven data at the temporary name is reported, never unlinked.
    expect(result.recovery).toContain(replacement);
    expect(published(dir)).toBe(false);

    // A later install neither adopts nor deletes the preserved switch entry; it reports it again.
    const retried = await install(dir, tarGzip(nodeFixtureEntries(interpreterScript())));
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    expect(retried.recovery).toContain(replacement);
    expect(readFileSync(replacement, "utf8")).toBe("keep\n");
  });

  it("refuses a second installer in this process while the lease is held", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    let overlapping: Promise<NodeRuntimeResult> | undefined;
    let held: string[] = [];
    let afterRefusal: string[] = [];
    const result = await install(dir, archive, {
      rename: async (from, to) => {
        if (overlapping === undefined) {
          // The first install is mid-transaction here: its lease is bound and its staging tree exists.
          held = readdirSync(join(dir, "runtime"));
          overlapping = install(dir, archive);
          await overlapping;
          afterRefusal = readdirSync(join(dir, "runtime"));
        }
        renameSync(from, to);
      },
    });

    expect(result.ok).toBe(true);
    if (overlapping === undefined) throw new Error("the overlap hook did not run");
    refusal(await overlapping, "NODE_RUNTIME_BUSY");
    // The lease is a live socket, so the runtime parent holds no lock entry, and the refused
    // installer changed nothing the first one had made.
    expect(held).not.toContain(".node-install.lock");
    expect(afterRefusal).toEqual(held);
    expect(readdirSync(releasesDir(dir))).toHaveLength(1);
  });

  it("refuses a concurrent install for a different state directory", async () => {
    const root = tempDir();
    const first = join(root, "one");
    const other = join(root, "two");
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const otherFetch = archiveSource(archive);
    let refused: NodeRuntimeResult | undefined;
    const result = await install(first, archive, {
      rename: async (from, to) => {
        if (refused === undefined) {
          refused = await install(other, archive, { fetchArchive: otherFetch.fetchArchive, openArchive: openArchiveStream });
        }
        renameSync(from, to);
      },
    });

    expect(result.ok).toBe(true);
    if (refused === undefined) throw new Error("the overlap hook did not run");
    // One lease serves the whole user: an unrelated state directory is refused, not installed beside it.
    refusal(refused, "NODE_RUNTIME_BUSY");
    expect(existsSync(other)).toBe(false);
    expect(otherFetch.calls()).toBe(0);
  });

  it("holds one lease through ASCII, Unicode and symlink aliases of the state path", async () => {
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    // Each case names one state path and an alias that the filesystem treats as the same entry, or
    // that the ASCII/Unicode casing rules equate; none may reach a second lease.
    const cases: readonly ((root: string) => { held: string; alias: string })[] = [
      (root) => ({ held: join(root, "State"), alias: join(root, "state") }),
      (root) => ({ held: join(root, "Straße"), alias: join(root, "STRASSE") }),
      (root) => {
        const held = join(root, "real");
        mkdirSync(held, { mode: 0o700 });
        symlinkSync(held, join(root, "link"), "dir");
        return { held, alias: join(root, "link") };
      },
    ];
    for (const make of cases) {
      const root = tempDir();
      const { held, alias } = make(root);
      const aliasFetch = archiveSource(archive);
      let refused: NodeRuntimeResult | undefined;
      const result = await install(held, archive, {
        rename: async (from, to) => {
          if (refused === undefined) {
            refused = await install(alias, archive, { fetchArchive: aliasFetch.fetchArchive, openArchive: openArchiveStream });
          }
          renameSync(from, to);
        },
      });

      expect(result.ok).toBe(true);
      if (refused === undefined) throw new Error("the overlap hook did not run");
      refusal(refused, "NODE_RUNTIME_BUSY");
      // The alias never began a download, so it cannot have started a second install.
      expect(aliasFetch.calls()).toBe(0);
    }
  });

  it("releases the lease on success, on a refusal and on a thrown install path", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));

    const thrown = await install(dir, archive, {
      afterVerified: () => {
        throw new Error("verification hook denied");
      },
    });
    refusal(thrown, "NODE_RUNTIME_FAILED");

    const first = await install(dir, archive);
    expect(first.ok).toBe(true);

    // A lease left behind by either earlier run would answer BUSY here.
    const second = await install(dir, archive);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.status).toBe("satisfied");
    expect(existsSync(join(dir, "runtime", ".node-install.lock"))).toBe(false);
  });

  it("finishes an install while a client holds the lease socket open", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    let client: Socket | undefined;
    let connected = false;
    let markClosed: (() => void) | undefined;
    const closed = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    const installPromise = install(dir, archive, {
      afterVerified: () => {
        // A local process connects to the lease port and never sends or closes. Extraction and the
        // probe below give the listener event-loop turns, so it accepts this connection before the
        // install ends: the listener only reserves the port and must drop it on arrival.
        const socket = connect({ port: NODE_RUNTIME_LEASE_PORT, host: "127.0.0.1" });
        client = socket;
        socket.on("error", () => {});
        socket.once("connect", () => {
          connected = true;
        });
        socket.once("close", () => markClosed?.());
      },
    });

    // Real time is the point: the defect is a kernel close waiting on a held socket, which fake
    // timers cannot advance, so the bound is a genuine wall-clock hang detector.
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), 1000);
    });
    const bounded = await Promise.race([installPromise.then(() => true), bound]);
    clearTimeout(timer);
    if (!bounded) client?.destroy();
    const result = await installPromise;
    client?.destroy();
    await closed;
    expect(bounded).toBe(true);
    expect(connected).toBe(true);
    expect(result.ok).toBe(true);
  });

  it("refuses a throwing install under an unreachable state directory and releases the lease", async () => {
    const root = tempDir();
    const dir = join(root, "nested", "state");
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const result = await install(dir, archive, {
      afterVerified: () => {
        // A non-directory above the state directory makes every later anchor check unreachable;
        // the install reports the thrown refusal instead of escaping with a rejection.
        renameSync(join(root, "nested"), join(root, "nested-original"));
        writeFileSync(join(root, "nested"), "keep\n");
        throw new Error("verification hook denied");
      },
    });

    refusal(result, "NODE_RUNTIME_FAILED");
    if (!result.ok) expect(result.message).toContain("verification hook denied");
    // The bounded refusal freed the port: the restored directory installs instead of answering BUSY.
    rmSync(join(root, "nested"), { force: true });
    renameSync(join(root, "nested-original"), join(root, "nested"));
    const later = await install(dir, archive);
    expect(later.ok).toBe(true);
  });

  it("refuses success when the runtime parent moved after the switch", async () => {
    const dir = tempDir();
    const releases = join(dir, "runtime", NODE_RELEASES_DIR);
    const result = await install(dir, tarGzip(nodeFixtureEntries(interpreterScript())), {
      rename: (from, to) => {
        renameSync(from, to);
        if (to !== nodeRuntimeRoot(dir)) return;
        renameSync(join(dir, "runtime"), join(dir, "runtime-original"));
        mkdirSync(join(dir, "runtime"), { mode: 0o700 });
      },
    });

    refusal(result, "NODE_RUNTIME_PATH_UNSAFE");
    if (result.ok) return;
    const release = readdirSync(join(dir, "runtime-original", NODE_RELEASES_DIR)).find(
      (name) => !name.endsWith(".tar.gz"),
    );
    if (release === undefined) throw new Error("the switch left no published release");
    // The public link and the release it may now resolve are reported, not reported as installed.
    expect(result.recovery).toEqual(expect.arrayContaining([nodeRuntimeRoot(dir), join(releases, release)]));
    // Nothing was removed after the mismatch: the release, its archive and the link are intact.
    expect(
      readdirSync(join(dir, "runtime-original", NODE_RELEASES_DIR)).some(
        (name) => name.startsWith(NODE_STAGING_PREFIX) && name.endsWith(".tar.gz"),
      ),
    ).toBe(true);
    expect(existsSync(join(dir, "runtime-original", "node"))).toBe(true);
  });

  it("cancels without deleting anything under a replaced releases parent", async () => {
    const dir = tempDir();
    const controller = new AbortController();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    let stagingName: string | undefined;
    let userStaging: string | undefined;
    let userArchive: string | undefined;
    const fetchArchive: ArchiveFetch = async () =>
      (async function* () {
        yield archive.subarray(0, 16);
        stagingName = readdirSync(releasesDir(dir)).find((name) => name.startsWith(NODE_STAGING_PREFIX));
        if (stagingName === undefined) throw new Error("the download left no staging directory");
        renameSync(releasesDir(dir), join(dir, "releases-original"));
        mkdirSync(releasesDir(dir), { mode: 0o700 });
        userStaging = join(releasesDir(dir), stagingName);
        userArchive = `${userStaging}.tar.gz`;
        mkdirSync(userStaging, { mode: 0o700 });
        writeFileSync(join(userStaging, "recovery.txt"), "keep\n");
        writeFileSync(userArchive, "keep\n");
        controller.abort();
        yield archive.subarray(16);
      })();

    const result = await installNodeRuntime({
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      fetchArchive,
      openArchive: openArchiveStream,
      signal: controller.signal,
    });

    refusal(result, "NODE_RUNTIME_CANCELLED");
    if (result.ok) return;
    if (stagingName === undefined || userStaging === undefined || userArchive === undefined) {
      throw new Error("the replacement hook did not run");
    }
    const stagingPath = userStaging;
    const archiveFile = userArchive;
    const stagingEntry = stagingName;
    expect(readFileSync(join(stagingPath, "recovery.txt"), "utf8")).toBe("keep\n");
    expect(readFileSync(archiveFile, "utf8")).toBe("keep\n");
    // The untrusted staging and archive pathnames are reported instead of being removed.
    expect(result.recovery?.some((path) => path.endsWith(stagingEntry))).toBe(true);
    expect(result.recovery?.some((path) => path.endsWith(`${stagingEntry}.tar.gz`))).toBe(true);
    // The bytes this run wrote stay in the original parent: nothing was removed from either tree.
    expect(readdirSync(join(dir, "releases-original"))).toHaveLength(2);
  });

  it("cancels without removing the staged tree it cannot prove", async () => {
    const dir = tempDir();
    const controller = new AbortController();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    let userData: string | undefined;
    const result = await install(dir, archive, {
      signal: controller.signal,
      afterVerified: (archivePath) => {
        // User data in the staged tree a recursive cancellation would remove with it.
        const staging = archivePath.slice(0, -".tar.gz".length);
        userData = join(staging, "user-data.txt");
        writeFileSync(userData, "keep\n");
        controller.abort();
      },
    });

    refusal(result, "NODE_RUNTIME_CANCELLED");
    if (result.ok) return;
    if (userData === undefined) throw new Error("the cancellation hook did not run");
    expect(readFileSync(userData, "utf8")).toBe("keep\n");
    // The staged tree is preserved and reported; only the archive this run created is gone.
    const stagingPath = userData.slice(0, userData.lastIndexOf("/"));
    expect(result.recovery).toEqual([stagingPath]);
    expect(existsSync(`${stagingPath}.tar.gz`)).toBe(false);
  });

  it("keeps the public executable resolvable while the release is replaced", async () => {
    const dir = tempDir();
    expect((await install(dir, tarGzip(nodeFixtureEntries(interpreterScript())))).ok).toBe(true);
    const previous = readlinkSync(nodeRuntimeRoot(dir));

    let done = false;
    let missed = 0;
    const poll = (async () => {
      while (!done) {
        try {
          readFileSync(nodeRuntimeExecutable(dir));
        } catch {
          missed += 1;
        }
        await new Promise<void>(setImmediate);
      }
    })();

    const result = await install(dir, variantArchive("EXTRA"), {
      rename: async (from, to) => {
        if (from.includes(".node-staging-") && to.startsWith(releasesDir(dir))) {
          // The staged tree is renamed while the previous release must still be selected.
          expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(previous);
          expect(existsSync(nodeRuntimeExecutable(dir))).toBe(true);
          for (let turn = 0; turn < 5; turn += 1) await new Promise<void>(setImmediate);
        }
        if (to === nodeRuntimeRoot(dir)) for (let turn = 0; turn < 5; turn += 1) await new Promise<void>(setImmediate);
        renameSync(from, to);
      },
    });
    done = true;
    await poll;

    expect(result.ok && result.status).toBe("installed");
    expect(missed).toBe(0);
    // The previous known-good release is kept for rollback.
    expect(readdirSync(releasesDir(dir))).toHaveLength(2);
  });

  it("preserves the prior release when publication stops before the switch", async () => {
    const dir = tempDir();
    const first = tarGzip(nodeFixtureEntries(interpreterScript()));
    const fetch = archiveSource(first);
    const options: NodeRuntimeOptions = {
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(first),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: fetch.fetchArchive,
    };
    expect((await installNodeRuntime(options)).ok).toBe(true);
    const selected = readlinkSync(nodeRuntimeRoot(dir));

    const crashed = await installNodeRuntime({
      ...options,
      expectedSha256: digestOf(variantArchive("EXTRA")),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: archiveSource(variantArchive("EXTRA")).fetchArchive,
      rename: async (from, to) => {
        if (to === nodeRuntimeRoot(dir)) throw new Error("crash before the switch");
        renameSync(from, to);
      },
    });

    refusal(crashed, "NODE_RUNTIME_PUBLISH_FAILED");
    // The verified publication survives the failed switch for the next install to select.
    expect(readdirSync(releasesDir(dir))).toHaveLength(2);
    expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(selected);
    expect(execFileSync(nodeRuntimeExecutable(dir), ["--version"], { encoding: "utf8" }).trim()).toBe(
      `v${NODE_RUNTIME_PIN.version}`,
    );

    // The pre-crash publication is an unselected generation: the retry rebuilds from the verified
    // archive instead of executing it, and the preserved tree stays on disk for the operator.
    const retryFetch = archiveSource(variantArchive("EXTRA"));
    const repaired = await installNodeRuntime({
      ...options,
      expectedSha256: digestOf(variantArchive("EXTRA")),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: retryFetch.fetchArchive,
    });
    expect(repaired.ok && repaired.status).toBe("installed");
    expect(retryFetch.calls()).toBe(1);
    const rebuilt = `${NODE_RUNTIME_PIN.version}-${digestOf(variantArchive("EXTRA"))}`;
    expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(join(NODE_RELEASES_DIR, `${rebuilt}-g1`));
    if (!repaired.ok) return;
    expect(repaired.runtime.root).toBe(realpathSync(join(releasesDir(dir), `${rebuilt}-g1`)));
    expect(repaired.recovery).toEqual(expect.arrayContaining([join(releasesDir(dir), rebuilt)]));
  });

  it("repairs a corrupt selected release without removing the tree consumers read", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    expect((await install(dir, archive)).ok).toBe(true);
    const selectedName = `${NODE_RUNTIME_PIN.version}-${digestOf(archive)}`;
    const selectedPath = join(releasesDir(dir), selectedName);
    // An unreadable marker makes the selected release incomplete while its interpreter still runs.
    writeFileSync(join(selectedPath, NODE_MARKER), "{}\n");

    let done = false;
    let missed = 0;
    const poll = (async () => {
      while (!done) {
        try {
          readFileSync(nodeRuntimeExecutable(dir));
        } catch {
          missed += 1;
        }
        await new Promise<void>(setImmediate);
      }
    })();

    const crashed = await install(dir, archive, {
      rename: async (from, to) => {
        if (to === nodeRuntimeRoot(dir)) {
          // The replacement is a distinct verified release; the selected tree is still in place.
          expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(join(NODE_RELEASES_DIR, selectedName));
          for (let turn = 0; turn < 5; turn += 1) await new Promise<void>(setImmediate);
          throw new Error("crash before the switch");
        }
        renameSync(from, to);
      },
    });
    done = true;
    await poll;

    refusal(crashed, "NODE_RUNTIME_PUBLISH_FAILED");
    expect(missed).toBe(0);
    expect(readFileSync(nodeRuntimeExecutable(dir), "utf8")).toBe(interpreterScript());
    expect(readFileSync(join(selectedPath, "bin", "node"), "utf8")).toBe(interpreterScript());
    const generations = readdirSync(releasesDir(dir)).filter((name) => name !== selectedName);
    expect(generations).toEqual([`${selectedName}-g1`]);
    // The distinct verified release survives the failed switch, but it is not the selection.
    expect(existsSync(join(releasesDir(dir), generations[0]!))).toBe(true);

    // The incomplete selection is rebuilt from the verified archive; the intact unselected
    // generation is never executed or adopted, and the damaged tree consumers read is kept.
    const fetch = archiveSource(archive);
    const repaired = await installNodeRuntime({
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: fetch.fetchArchive,
    });

    expect(repaired.ok && repaired.status).toBe("installed");
    expect(fetch.calls()).toBe(1);
    expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(join(NODE_RELEASES_DIR, `${selectedName}-g2`));
    if (!repaired.ok) return;
    expect(repaired.runtime.root).toBe(realpathSync(join(releasesDir(dir), `${selectedName}-g2`)));
    expect(existsSync(join(releasesDir(dir), generations[0]!))).toBe(true);
    expect(readFileSync(join(selectedPath, "bin", "node"), "utf8")).toBe(interpreterScript());
    expect(execFileSync(nodeRuntimeExecutable(dir), ["--version"], { encoding: "utf8" }).trim()).toBe(
      `v${NODE_RUNTIME_PIN.version}`,
    );
  });

  it("preserves unproven staging entries and an occupied release name", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const releases = releasesDir(dir);
    mkdirSync(releases, { recursive: true, mode: 0o700 });
    const userStaging = join(releases, ".node-staging-777777");
    mkdirSync(userStaging, { mode: 0o700 });
    writeFileSync(join(userStaging, "recovery.txt"), "keep\n");
    const userArchive = `${userStaging}.tar.gz`;
    writeFileSync(userArchive, "keep\n");
    const occupied = join(releases, `${NODE_RUNTIME_PIN.version}-${digestOf(archive)}`);
    mkdirSync(occupied, { mode: 0o700 });
    writeFileSync(join(occupied, "recovery.txt"), "keep\n");

    const result = await install(dir, archive);

    expect(result.ok && result.status).toBe("installed");
    if (!result.ok) return;
    expect(readFileSync(join(userStaging, "recovery.txt"), "utf8")).toBe("keep\n");
    expect(readFileSync(userArchive, "utf8")).toBe("keep\n");
    expect(readFileSync(join(occupied, "recovery.txt"), "utf8")).toBe("keep\n");
    expect(result.recovery).toHaveLength(3);
    expect(result.recovery).toEqual(expect.arrayContaining([userStaging, userArchive, occupied]));
    // Nothing was replaced in place: the verified publication took a distinct generation.
    expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(
      join(NODE_RELEASES_DIR, `${NODE_RUNTIME_PIN.version}-${digestOf(archive)}-g1`),
    );
  });

  it("preserves copied staging and release recovery trees on every outcome", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const releases = releasesDir(dir);
    mkdirSync(releases, { recursive: true, mode: 0o700 });
    // A user's copy of an interrupted staging tree: no marker exists, and recovery is by pathname.
    const copiedStaging = join(releases, `${NODE_STAGING_PREFIX}999999-copied`);
    mkdirSync(copiedStaging, { mode: 0o700 });
    writeFileSync(join(copiedStaging, "recovery.txt"), "keep\n");
    const copiedArchive = `${copiedStaging}.tar.gz`;
    writeFileSync(copiedArchive, "keep\n");
    // A user's copy of a release of this exact build, marker included, in a later generation.
    const copiedRelease = join(releases, `${NODE_RUNTIME_PIN.version}-${digestOf(archive)}-g7`);
    mkdirSync(copiedRelease, { mode: 0o700 });
    writeFileSync(
      join(copiedRelease, NODE_MARKER),
      `${JSON.stringify({
        version: NODE_RUNTIME_PIN.version,
        target: "darwin-arm64",
        archiveSha256: digestOf(archive),
        executableSha256: "0".repeat(64),
      })}\n`,
    );
    writeFileSync(join(copiedRelease, "recovery.txt"), "keep\n");

    // A failed publication keeps all three; so does the successful install that follows.
    const failedPublication = await install(dir, archive, {
      rename: () => {
        throw new Error("rename denied");
      },
    });
    refusal(failedPublication, "NODE_RUNTIME_PUBLISH_FAILED");

    const result = await install(dir, archive);

    expect(result.ok && result.status).toBe("installed");
    if (!result.ok) return;
    expect(readFileSync(join(copiedStaging, "recovery.txt"), "utf8")).toBe("keep\n");
    expect(readFileSync(copiedArchive, "utf8")).toBe("keep\n");
    expect(readFileSync(join(copiedRelease, "recovery.txt"), "utf8")).toBe("keep\n");
    expect(result.recovery).toEqual(expect.arrayContaining([copiedStaging, copiedArchive, copiedRelease]));
  });

  it("keeps every pre-existing release and reports it instead of pruning", async () => {
    const dir = tempDir();
    expect((await install(dir, tarGzip(nodeFixtureEntries(interpreterScript())))).ok).toBe(true);
    expect((await install(dir, variantArchive("EXTRA"))).ok).toBe(true);

    const junk = join(releasesDir(dir), "junk");
    mkdirSync(junk);
    writeFileSync(join(junk, "keep.txt"), "keep\n");
    const before = readdirSync(releasesDir(dir));
    const third = await install(dir, variantArchive("THIRD"));

    expect(third.ok && third.status).toBe("installed");
    if (!third.ok) return;
    expect(readFileSync(join(junk, "keep.txt"), "utf8")).toBe("keep\n");
    // No release is pruned: every tree that existed before the third install is still complete.
    expect(readdirSync(releasesDir(dir))).toHaveLength(before.length + 1);
    for (const name of before.filter((entry) => entry !== "junk")) {
      expect(existsSync(join(releasesDir(dir), name, "bin", "node"))).toBe(true);
    }
    // The two releases this install did not select are reported as operator cleanup, beside the junk.
    expect(third.recovery?.slice().sort()).toEqual(
      before.map((entry) => join(releasesDir(dir), entry)).sort(),
    );
  });

  it("preserves and reports legacy recovery directories beside a valid runtime", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    expect((await install(dir, archive)).ok).toBe(true);

    const recovery = join(dir, "runtime", "node.old-999999");
    mkdirSync(recovery);
    writeFileSync(join(recovery, "user-data.txt"), "keep\n");

    const second = await install(dir, archive);

    expect(second.ok && second.status).toBe("satisfied");
    if (!second.ok) return;
    expect(second.recovery).toEqual([recovery]);
    expect(readFileSync(join(recovery, "user-data.txt"), "utf8")).toBe("keep\n");
  });

  it("rebuilds beside a legacy recovery tree when nothing is selected", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const recovery = join(dir, "runtime", "node.old-424242");
    mkdirSync(join(recovery, "bin"), { recursive: true });
    writeFileSync(join(recovery, "user-data.txt"), "keep\n");

    const fetch = archiveSource(archive);
    const result = await installNodeRuntime({
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: fetch.fetchArchive,
    });

    // A missing selector never blocks a verified rebuild: the recovery tree is reported, not touched.
    expect(result.ok && result.status).toBe("installed");
    expect(fetch.calls()).toBe(1);
    expect(existsSync(join(recovery, "user-data.txt"))).toBe(true);
    expect(readFileSync(join(recovery, "user-data.txt"), "utf8")).toBe("keep\n");
    if (!result.ok) return;
    expect(result.recovery).toEqual([recovery]);
    expect(readlinkSync(nodeRuntimeRoot(dir))).toBe(
      join(NODE_RELEASES_DIR, `${NODE_RUNTIME_PIN.version}-${digestOf(archive)}`),
    );
    expect(execFileSync(nodeRuntimeExecutable(dir), ["--version"], { encoding: "utf8" }).trim()).toBe(
      `v${NODE_RUNTIME_PIN.version}`,
    );
  });

  it("names the supported builds instead of selecting another one", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const fetch = archiveSource(archive);

    const result = await installNodeRuntime({
      stateDir: dir,
      platform: "win32",
      arch: "x64",
      openArchive: openArchiveStream,
      fetchArchive: fetch.fetchArchive,
    });

    refusal(result, "NODE_RUNTIME_PLATFORM_UNSUPPORTED");
    if (!result.ok) expect(result.message).toContain("darwin-arm64");
    expect(fetch.calls()).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses a foreign loopback listener without touching the state directory", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const fetch = archiveSource(archive);
    const foreign = createServer();
    await new Promise<void>((resolve) => {
      foreign.listen({ port: NODE_RUNTIME_LEASE_PORT, host: "127.0.0.1", exclusive: true }, resolve);
    });
    try {
      const result = await install(dir, archive, { fetchArchive: fetch.fetchArchive, openArchive: openArchiveStream });

      refusal(result, "NODE_RUNTIME_BUSY");
      // The lease binds before the first mutation, so not even the state directory was created.
      expect(readdirSync(dir)).toEqual([]);
      expect(fetch.calls()).toBe(0);
      // The foreign process is never inspected, signalled or cleaned up by the installer.
      expect(foreign.listening).toBe(true);
    } finally {
      await new Promise<void>((closed) => foreign.close(() => closed()));
    }
  });

  it("cancels mid-download and keeps the staged tree it cannot prove", async () => {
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
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      fetchArchive,
      openArchive: openArchiveStream,
      signal: controller.signal,
    });

    refusal(result, "NODE_RUNTIME_CANCELLED");
    if (result.ok) return;
    expect(published(dir)).toBe(false);
    // Only the partial archive this run created is gone; the staged tree is preserved and named.
    const [staged] = readdirSync(releasesDir(dir));
    expect(staged?.startsWith(NODE_STAGING_PREFIX)).toBe(true);
    expect(result.recovery).toEqual([join(releasesDir(dir), staged!)]);
  });

  it("bounds the whole download with one deadline and releases the lease", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));

    const result = await installNodeRuntime({
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(archive),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      // Real time is the point: the deadline is `AbortSignal.timeout`, which fake timers do not
      // control, so the bound is genuine wall-clock behavior measured in tens of milliseconds.
      downloadDeadlineMs: 25,
      // A body that keeps making progress but never ends: no real network is involved.
      openArchive: openArchiveStream,
      fetchArchive: async () =>
        (async function* () {
          for (;;) {
            await new Promise<void>((resolve) => setTimeout(resolve, 1));
            yield Buffer.alloc(0);
          }
        })(),
    });

    refusal(result, "NODE_RUNTIME_DOWNLOAD_FAILED");
    if (result.ok) return;
    expect(result.message).toContain("25 ms");
    expect(published(dir)).toBe(false);
    // The staged tree this run created is preserved and named; only its own archive is removed.
    const [staged] = readdirSync(releasesDir(dir));
    expect(staged?.startsWith(NODE_STAGING_PREFIX)).toBe(true);
    expect(result.recovery).toEqual([join(releasesDir(dir), staged!)]);
    expect(existsSync(`${join(releasesDir(dir), staged!)}.tar.gz`)).toBe(false);

    // The deadline refusal released the fixed-port lease: the next install completes.
    const later = await install(dir, archive);
    expect(later.ok).toBe(true);
  });

  it("cancels a stalled response or body without waiting for the deadline", async () => {
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    // A finite deadline only bounds the failure mode: a cancelling source must return immediately.
    const stalled = (
      signal: AbortSignal,
      source: () => Promise<AsyncIterable<Uint8Array>> | AsyncIterable<Uint8Array>,
    ) =>
      installNodeRuntime({
        stateDir: tempDir(),
        platform: "darwin",
        arch: "arm64",
        expectedSha256: digestOf(archive),
        expectedExecutableSha256: FIXTURE_EXECUTABLE,
        downloadDeadlineMs: 1_000,
        signal,
        openArchive: openArchiveStream,
        fetchArchive: async () => source(),
      });

    // The response never arrives and the source ignores the composed signal.
    const response = new AbortController();
    const stalledResponse = stalled(response.signal, () => {
      response.abort();
      return new Promise<never>(() => {});
    });
    refusal(await stalledResponse, "NODE_RUNTIME_CANCELLED");

    // The body stalls in a pending read after its first chunk.
    const body = new AbortController();
    const stalledBody = stalled(body.signal, () =>
      (async function* () {
        yield archive.subarray(0, 16);
        body.abort();
        await new Promise<void>(() => {});
      })(),
    );
    refusal(await stalledBody, "NODE_RUNTIME_CANCELLED");

    // Both cancellations released the fixed-port lease.
    const later = await install(tempDir(), archive);
    expect(later.ok).toBe(true);
  });

  it("names an initial connection failure as a download refusal", async () => {
    const dir = tempDir();
    const result = await installNodeRuntime({
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(Buffer.from("archive")),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      openArchive: openArchiveStream,
      fetchArchive: async () => {
        throw new Error("getaddrinfo ENOTFOUND nodejs.org");
      },
    });

    refusal(result, "NODE_RUNTIME_DOWNLOAD_FAILED");
    if (result.ok) return;
    expect(result.message).toContain("ENOTFOUND");
    const [staged] = readdirSync(releasesDir(dir));
    expect(staged?.startsWith(NODE_STAGING_PREFIX)).toBe(true);
    expect(result.recovery).toEqual([join(releasesDir(dir), staged!)]);
  });

  it("names an abort while awaiting the initial response as cancelled", async () => {
    const dir = tempDir();
    const controller = new AbortController();
    const result = await installNodeRuntime({
      stateDir: dir,
      platform: "darwin",
      arch: "arm64",
      expectedSha256: digestOf(Buffer.from("archive")),
      expectedExecutableSha256: FIXTURE_EXECUTABLE,
      signal: controller.signal,
      openArchive: openArchiveStream,
      fetchArchive: async () => {
        controller.abort();
        throw new Error("The operation was aborted");
      },
    });

    refusal(result, "NODE_RUNTIME_CANCELLED");
    if (result.ok) return;
    const [staged] = readdirSync(releasesDir(dir));
    expect(staged?.startsWith(NODE_STAGING_PREFIX)).toBe(true);
    expect(result.recovery).toEqual([join(releasesDir(dir), staged!)]);
  });

  it("reports the paths a failed file-only cleanup could not remove", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    const seen: string[] = [];
    const denied = (path: string): void => {
      seen.push(path);
      if (path.includes(NODE_STAGING_PREFIX)) throw new Error("denied");
      unlinkSync(path);
    };

    const result = await install(dir, archive, { remove: denied });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Settlement reaches the archive it wrote and nothing else; a directory is never its target.
    expect(seen).toHaveLength(1);
    const archiveFile = seen[0]!;
    expect(archiveFile).toMatch(/\.node-staging-[^/]+\.tar\.gz$/);
    expect(result.cleanup).toEqual(seen);
    expect(existsSync(archiveFile)).toBe(true);
    expect(statSync(archiveFile).isFile()).toBe(true);
  });

  it("reports a directory that replaced the archive instead of removing a tree", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));
    let replaced: string | undefined;

    const result = await install(dir, archive, {
      afterVerified: (archivePath) => {
        // A directory at the archive pathname must never be removed by recursive cleanup.
        unlinkSync(archivePath);
        mkdirSync(archivePath, { mode: 0o700 });
        writeFileSync(join(archivePath, "keep.txt"), "keep\n");
        replaced = archivePath;
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok === false) return;
    if (replaced === undefined) throw new Error("the replacement hook did not run");
    const kept = replaced;
    expect(readFileSync(join(kept, "keep.txt"), "utf8")).toBe("keep\n");
    expect(result.cleanup).toBeUndefined();
    expect(result.recovery).toContain(kept);
  });

  it("reports a publish failure and keeps the verified staged tree", async () => {
    const dir = tempDir();
    const archive = tarGzip(nodeFixtureEntries(interpreterScript()));

    const result = await install(dir, archive, {
      rename: () => {
        throw new Error("rename denied");
      },
    });

    refusal(result, "NODE_RUNTIME_PUBLISH_FAILED");
    if (result.ok) return;
    expect(published(dir)).toBe(false);
    const [staged] = readdirSync(releasesDir(dir));
    expect(staged?.startsWith(NODE_STAGING_PREFIX)).toBe(true);
    expect(readFileSync(join(releasesDir(dir), staged!, "bin", "node"), "utf8")).toBe(interpreterScript());
    expect(result.recovery).toEqual([join(releasesDir(dir), staged!)]);
  });
});
