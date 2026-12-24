import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The one app-level release lock shipped beside this module. */
const RELEASE_LOCK = new URL("./release-lock.json", import.meta.url);

/** The exact versions one application release ships: the app, the owned Node build and dsh. */
interface AppReleaseLock {
  readonly appVersion: string;
  readonly node: string;
  readonly dsh: string;
  /** The Node builds this release's dsh accepts, as `^x.y.z` / `>=x.y.z` alternatives. */
  readonly nodeRange: string;
}

const VERSION_KEYS = ["appVersion", "node", "dsh"] as const;

const LOCK_KEYS = [...VERSION_KEYS, "nodeRange"] as const;

/** `x.y.z` with an optional prerelease: the only spelling a version may carry. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** The one range grammar the Hub and the console evaluate; anything else is refused, not guessed. */
const NODE_RANGE = /^(?:\^|>=)\d+\.\d+\.\d+(?:\s*\|\|\s*(?:\^|>=)\d+\.\d+\.\d+)*$/;

function invalid(source: string, detail: string): Error {
  return new Error(`RELEASE_LOCK_INVALID: ${source}: ${detail}`);
}

/**
 * Parses the one lock. Every named version must be an exact version and no other key may appear, so
 * a missing, malformed or stale entry fails here instead of becoming an unpinned component.
 */
export function parseReleaseLock(text: string, source = "release-lock.json"): AppReleaseLock {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw invalid(source, `not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw invalid(source, "not an object");
  const record = raw as Record<string, unknown>;
  const declared = new Set<string>(LOCK_KEYS);
  const unknown = Object.keys(record).filter((key) => !declared.has(key));
  if (unknown.length > 0) throw invalid(source, `unknown keys: ${unknown.join(", ")}`);
  for (const key of VERSION_KEYS) {
    const value = record[key];
    if (typeof value !== "string" || !EXACT_VERSION.test(value)) {
      throw invalid(source, `${key} must be an exact version, got ${JSON.stringify(value)}`);
    }
  }
  const nodeRange = record.nodeRange;
  if (typeof nodeRange !== "string" || !NODE_RANGE.test(nodeRange)) {
    throw invalid(
      source,
      `nodeRange must be ^x.y.z or >=x.y.z alternatives, got ${JSON.stringify(nodeRange)}`,
    );
  }
  return Object.freeze({
    appVersion: record.appVersion as string,
    node: record.node as string,
    dsh: record.dsh as string,
    nodeRange,
  });
}

/**
 * Reads the shipped lock. A missing or unreadable file takes the same named refusal as a malformed
 * one, so module initialization never leaks a raw filesystem error.
 */
export function loadReleaseLock(source: string = fileURLToPath(RELEASE_LOCK)): AppReleaseLock {
  let text: string;
  try {
    text = readFileSync(source, "utf8");
  } catch (error) {
    throw invalid(source, `unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseReleaseLock(text, source);
}

/** The one lock this build ships, read beside the compiled module. */
export const APP_RELEASE_LOCK: AppReleaseLock = loadReleaseLock();
