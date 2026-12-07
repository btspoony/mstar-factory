import { existsSync, lstatSync, mkdirSync, realpathSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { ok, validSegment, type DomainError, type FactoryId, type Result } from "../domain/index.ts";

/** The trusted factory tenancy: the only two values a factory-scoped adapter may receive. */
export interface FactoryRuntimeContext {
  readonly factoryId: FactoryId;
  readonly factoryDir: string;
}

/** The only names that carry the context across the Hub/dsh boundary. */
export const FACTORY_ID_ENV = "MSTAR_FACTORY_ID";
export const FACTORY_DIR_ENV = "MSTAR_FACTORY_DIR";

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function unsafe(message: string, details: Record<string, unknown> = {}): DomainError {
  return { code: "FACTORY_ROOT_UNSAFE", message, details };
}

/**
 * Creates a missing directory `0700`. An existing component must be a real directory, never a
 * symlink, and its canonical path must be itself: `stateDir` is already canonical, so anything else
 * would let a factory root point outside the Hub state directory.
 */
function ensurePrivateDirectory(dir: string): DomainError | null {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") {
      return unsafe(`The factory directory could not be created: ${messageOf(cause)}`, { dir });
    }
  }
  let stat: Stats;
  try {
    stat = lstatSync(dir);
  } catch (cause) {
    return unsafe(`The factory directory does not resolve: ${messageOf(cause)}`, { dir });
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return unsafe("The factory directory must be a real directory, not a symlink or file", { dir });
  }
  let canonical: string;
  try {
    canonical = realpathSync(dir);
  } catch (cause) {
    return unsafe(`The factory directory does not resolve: ${messageOf(cause)}`, { dir });
  }
  if (canonical !== dir) {
    return unsafe("The factory directory is not its canonical path", { dir, canonical });
  }
  return null;
}

/**
 * The only factory-root authority: `<canonicalStateDir>/factories/<factoryId>`. `stateDir` must be
 * the already validated absolute `MSTAR_HUB_STATE_DIR`, and no caller-supplied directory or cwd is
 * consulted — extra properties on the input are ignored. The id is trusted from the registry on the
 * caller's word: this resolver derives a root from it and reads no registry.
 *
 * `requireExisting` refuses a root that is not already on disk instead of creating it, so a caller
 * holding an untrusted id cannot materialize one. This is a directory check only: it does not read
 * the factory registry, so an existing root a registry does not list still resolves.
 */
export function resolveFactoryRuntimeContext(input: {
  readonly stateDir: string;
  readonly factoryId: string;
  readonly requireExisting?: boolean;
}): Result<FactoryRuntimeContext> {
  if (typeof input.stateDir !== "string" || input.stateDir === "" || !isAbsolute(input.stateDir)) {
    return { ok: false, error: unsafe("The Hub state directory must be an absolute path") };
  }
  let canonicalStateDir: string;
  try {
    canonicalStateDir = realpathSync(input.stateDir);
  } catch (cause) {
    return {
      ok: false,
      error: unsafe(`The Hub state directory does not resolve: ${messageOf(cause)}`),
    };
  }
  let factoryId: string;
  try {
    factoryId = validSegment(input.factoryId, "factoryId");
  } catch (cause) {
    return { ok: false, error: unsafe(messageOf(cause)) };
  }

  const factoriesDir = join(canonicalStateDir, "factories");
  const factoryDir = join(factoriesDir, factoryId);
  // A missing root is refused before either component is created.
  if (input.requireExisting === true && !existsSync(factoryDir)) {
    return { ok: false, error: unsafe("The factory directory does not exist", { dir: factoryDir }) };
  }
  const problem = ensurePrivateDirectory(factoriesDir) ?? ensurePrivateDirectory(factoryDir);
  if (problem !== null) return { ok: false, error: problem };
  return ok({ factoryId: factoryId as FactoryId, factoryDir });
}

/**
 * Decodes the guarded child environment. It validates only what the environment can prove — the id
 * rule and the canonical `<stateDir>/factories/<id>` shape — so a forged or stale directory is
 * refused before any notepad open; the Hub remains the authority that wrote these values.
 */
export function readFactoryRuntimeContextFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Result<FactoryRuntimeContext> {
  const rawId = env[FACTORY_ID_ENV];
  const rawDir = env[FACTORY_DIR_ENV];
  if (rawId === undefined || rawId === "") {
    return { ok: false, error: unsafe(`${FACTORY_ID_ENV} is missing`) };
  }
  if (rawDir === undefined || rawDir === "" || !isAbsolute(rawDir)) {
    return { ok: false, error: unsafe(`${FACTORY_DIR_ENV} must be an absolute path`) };
  }
  let factoryId: string;
  try {
    factoryId = validSegment(rawId, "factoryId");
  } catch (cause) {
    return { ok: false, error: unsafe(messageOf(cause)) };
  }
  if (basename(rawDir) !== factoryId || basename(dirname(rawDir)) !== "factories") {
    return {
      ok: false,
      error: unsafe(`The factory directory does not match ${FACTORY_ID_ENV}`, { factoryId }),
    };
  }
  let stat: Stats;
  try {
    stat = lstatSync(rawDir);
  } catch (cause) {
    return { ok: false, error: unsafe(`The factory directory does not resolve: ${messageOf(cause)}`) };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return {
      ok: false,
      error: unsafe("The factory directory must be a real directory, not a symlink or file"),
    };
  }
  let canonical: string;
  try {
    canonical = realpathSync(rawDir);
  } catch (cause) {
    return { ok: false, error: unsafe(`The factory directory does not resolve: ${messageOf(cause)}`) };
  }
  if (canonical !== rawDir) {
    return { ok: false, error: unsafe("The factory directory is not its canonical path") };
  }
  return ok({ factoryId: factoryId as FactoryId, factoryDir: rawDir });
}

/** The guarded child environment's factory keys; the two values only ever come from a resolved context. */
export function factoryContextEnv(context: FactoryRuntimeContext): Readonly<Record<string, string>> {
  return { [FACTORY_ID_ENV]: context.factoryId, [FACTORY_DIR_ENV]: context.factoryDir };
}
