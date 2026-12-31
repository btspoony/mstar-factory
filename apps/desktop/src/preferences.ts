/**
 * The persisted driving-engine preference: one JSON file under the host data directory.
 * Nothing here reads an environment variable or constructs a path outside `appDataPaths`.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "fs/promises";
import { appDataPaths } from "./app-data";

export interface StoredModelPreference {
  readonly provider?: string;
  readonly modelId: string;
}

export interface StoredPreferences {
  readonly selectedEngineId: string;
  readonly model?: StoredModelPreference;
  readonly syncHcLabels?: boolean;
}

/**
 * The filesystem calls a preference read or write needs. Tests cover both the default
 * NSH_IO under `process.dataDir` and an injected in-memory implementation of this seam.
 */
export interface PreferencesIo {
  mkdir(path: string, options: { readonly recursive: boolean }): Promise<void>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

const NSH_IO: PreferencesIo = {
  mkdir: (path, options) => mkdir(path, options),
  readFile: (path, encoding) => readFile(path, encoding),
  writeFile: (path, data) => writeFile(path, data),
  rename: (from, to) => rename(from, to),
  unlink: (path) => unlink(path),
};

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Strict shape check: only known fields survive, and any wrong field rejects the record. */
function normalizePreferences(value: unknown): StoredPreferences | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as { selectedEngineId?: unknown; model?: unknown; syncHcLabels?: unknown };
  if (record.syncHcLabels !== undefined && typeof record.syncHcLabels !== "boolean") return null;
  const syncField = record.syncHcLabels === undefined ? {} : { syncHcLabels: record.syncHcLabels };
  if (!nonEmpty(record.selectedEngineId)) {
    if (
      (record.selectedEngineId === undefined || record.selectedEngineId === "") &&
      typeof record.syncHcLabels === "boolean" &&
      record.model === undefined
    ) {
      return { selectedEngineId: "", syncHcLabels: record.syncHcLabels };
    }
    return null;
  }
  if (record.model === undefined) return { selectedEngineId: record.selectedEngineId, ...syncField };
  if (typeof record.model !== "object" || record.model === null || Array.isArray(record.model)) return null;
  const model = record.model as { provider?: unknown; modelId?: unknown };
  if (!nonEmpty(model.modelId)) return null;
  if (model.provider !== undefined && !nonEmpty(model.provider)) return null;
  return {
    selectedEngineId: record.selectedEngineId,
    model:
      model.provider === undefined
        ? { modelId: model.modelId }
        : { provider: model.provider, modelId: model.modelId },
    ...syncField,
  };
}

export function isHcLabelSyncEnabled(prefs: StoredPreferences | null): boolean {
  return prefs?.syncHcLabels !== false;
}

/** Reads the stored preference; a missing file, bad JSON or bad shape is `null`, never a throw. */
export async function readPreferences(
  dataDir: string | null,
  io: PreferencesIo = NSH_IO,
): Promise<StoredPreferences | null> {
  const paths = appDataPaths(dataDir);
  if (paths === null) return null;
  try {
    const raw = await io.readFile(paths.preferences, "utf8");
    return normalizePreferences(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Persists the preference atomically through a sibling temp file and a rename; any IO failure
 * cleans the temp file when it can and returns `false` without throwing.
 */
export async function writePreferences(
  dataDir: string | null,
  prefs: StoredPreferences,
  io: PreferencesIo = NSH_IO,
): Promise<boolean> {
  const paths = appDataPaths(dataDir);
  const normalized = normalizePreferences(prefs);
  if (paths === null || normalized === null) return false;
  const temporary = `${paths.preferences}.${randomUUID()}.tmp`;
  try {
    await io.mkdir(paths.dataDir, { recursive: true });
    await io.writeFile(temporary, `${JSON.stringify(normalized, null, 2)}\n`);
    await io.rename(temporary, paths.preferences);
    return true;
  } catch {
    try {
      await io.unlink(temporary);
    } catch {
      // The temp file may never have been created; the write already failed.
    }
    return false;
  }
}

/** Writes the preference and verifies the stored record by reading it back. */
export async function savePreferences(
  dataDir: string | null,
  prefs: StoredPreferences,
  io: PreferencesIo = NSH_IO,
): Promise<boolean> {
  const normalized = normalizePreferences(prefs);
  if (normalized === null || !(await writePreferences(dataDir, normalized, io))) return false;
  const stored = await readPreferences(dataDir, io);
  return JSON.stringify(stored) === JSON.stringify(normalized);
}
