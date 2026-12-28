import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Result } from "../domain/index.js";
import {
  factoryContextEnv,
  readFactoryRuntimeContextFromEnv,
  resolveFactoryRuntimeContext,
  type FactoryRuntimeContext,
} from "./factory-runtime-context.js";

const dirs: string[] = [];

/** `mkdtemp` sits under macOS's `/var` symlink, so the state dir is canonical before it is used. */
function newStateDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mstar-factory-context-")));
  dirs.push(dir);
  return dir;
}

function envFor(
  stateDir: string,
  factoryId = "factory-1",
): { readonly env: NodeJS.ProcessEnv; readonly dir: string } {
  const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId });
  if (!resolved.ok) throw new Error(resolved.error.message);
  return { env: { ...factoryContextEnv(resolved.value) }, dir: resolved.value.factoryDir };
}

function expectRootUnsafe(result: Result<FactoryRuntimeContext>): void {
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error.code).toBe("FACTORY_ROOT_UNSAFE");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("resolveFactoryRuntimeContext", () => {
  it("derives exactly <stateDir>/factories/<factoryId> with 0700 directories", () => {
    const stateDir = newStateDir();

    const result = resolveFactoryRuntimeContext({ stateDir, factoryId: "factory-1" });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.factoryId).toBe("factory-1");
    expect(result.value.factoryDir).toBe(join(stateDir, "factories", "factory-1"));
    expect(statSync(result.value.factoryDir).isDirectory()).toBe(true);
    expect(statSync(join(stateDir, "factories")).mode & 0o777).toBe(0o700);
    expect(statSync(result.value.factoryDir).mode & 0o777).toBe(0o700);
  });

  it("ignores a caller-supplied factory directory and never infers one from cwd", () => {
    const stateDir = newStateDir();
    const forged = join(stateDir, "forged");

    // A model-supplied argument can add properties, but the resolver derives the root from the id.
    const input = { stateDir, factoryId: "factory-1", factoryDir: forged };
    const result = resolveFactoryRuntimeContext(input);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.factoryDir).toBe(join(stateDir, "factories", "factory-1"));
    expect(existsSync(forged)).toBe(false);
  });

  it("refuses a relative state directory before creating anything", () => {
    expectRootUnsafe(resolveFactoryRuntimeContext({ stateDir: "relative/state", factoryId: "factory-1" }));
  });

  it("refuses a state directory that does not exist", () => {
    const stateDir = join(newStateDir(), "missing");

    const result = resolveFactoryRuntimeContext({ stateDir, factoryId: "factory-1" });

    expectRootUnsafe(result);
    if (result.ok) return;
    // Public refusal copy: no OS text, no path, no details object carrying either.
    expect(result.error.message).toBe("The Hub state directory does not resolve");
    expect(result.error.details).toEqual({});
    expect(JSON.stringify(result.error)).not.toContain(stateDir);
  });

  it("refuses id segments that could move the factory root", () => {
    const stateDir = newStateDir();

    for (const factoryId of ["", ".", "..", "a/b", "a\\b", "a\0b"]) {
      const result = resolveFactoryRuntimeContext({ stateDir, factoryId });
      expect(result.ok, JSON.stringify(factoryId)).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("FACTORY_ROOT_UNSAFE");
    }
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it("refuses a symlinked factory root", () => {
    const stateDir = newStateDir();
    const target = join(stateDir, "target");
    mkdirSync(join(stateDir, "factories"), { recursive: true, mode: 0o700 });
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, join(stateDir, "factories", "factory-1"));

    const result = resolveFactoryRuntimeContext({ stateDir, factoryId: "factory-1" });

    expect(result).toEqual({
      ok: false,
      error: {
        code: "FACTORY_ROOT_UNSAFE",
        message: "The factory directory must be a real directory, not a symlink or file",
        details: {},
      },
    });
    expect(JSON.stringify(result)).not.toContain(stateDir);
  });

  it("refuses a symlinked factories parent or a file at the factory root", () => {
    const stateDir = newStateDir();
    const target = join(stateDir, "factories-real");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, join(stateDir, "factories"));
    expectRootUnsafe(resolveFactoryRuntimeContext({ stateDir, factoryId: "factory-1" }));

    const fileState = newStateDir();
    mkdirSync(join(fileState, "factories"), { mode: 0o700 });
    writeFileSync(join(fileState, "factories", "factory-1"), "");
    expectRootUnsafe(resolveFactoryRuntimeContext({ stateDir: fileState, factoryId: "factory-1" }));
  });

  it("derives a distinct root for the same id under another state directory", () => {
    const first = resolveFactoryRuntimeContext({ stateDir: newStateDir(), factoryId: "factory-1" });
    const second = resolveFactoryRuntimeContext({ stateDir: newStateDir(), factoryId: "factory-1" });

    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value.factoryDir).not.toBe(second.value.factoryDir);
  });
});

describe("readFactoryRuntimeContextFromEnv", () => {
  it("round-trips the guarded environment values", () => {
    const stateDir = newStateDir();
    const { env } = envFor(stateDir);

    const read = readFactoryRuntimeContextFromEnv(env);

    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.factoryId).toBe("factory-1");
    expect(read.value.factoryDir).toBe(join(stateDir, "factories", "factory-1"));
  });

  it("refuses missing and relative values", () => {
    expect(readFactoryRuntimeContextFromEnv({}).ok).toBe(false);
    expectRootUnsafe(
      readFactoryRuntimeContextFromEnv({
        MSTAR_FACTORY_ID: "factory-1",
        MSTAR_FACTORY_DIR: "factories/factory-1",
      }),
    );
  });

  it("refuses a directory that belongs to another factory id", () => {
    const { env } = envFor(newStateDir(), "factory-a");

    expectRootUnsafe(readFactoryRuntimeContextFromEnv({ ...env, MSTAR_FACTORY_ID: "factory-b" }));
  });

  it("refuses a non-canonical or symlinked directory", () => {
    const stateDir = newStateDir();
    const { env, dir } = envFor(stateDir);

    expectRootUnsafe(
      readFactoryRuntimeContextFromEnv({
        ...env,
        MSTAR_FACTORY_DIR: `${stateDir}/factories/../factories/factory-1`,
      }),
    );

    const target = join(stateDir, "target");
    mkdirSync(target, { mode: 0o700 });
    rmSync(dir, { recursive: true, force: true });
    symlinkSync(target, dir);
    expectRootUnsafe(readFactoryRuntimeContextFromEnv(env));
  });

  it("refuses an invalid id even when the directory shape matches", () => {
    const { env } = envFor(newStateDir());

    expectRootUnsafe(readFactoryRuntimeContextFromEnv({ ...env, MSTAR_FACTORY_ID: ".." }));
  });
});
