import { expect, test } from "nsh/test";
import {
  isHcLabelSyncEnabled,
  readPreferences,
  savePreferences,
  writePreferences,
  type PreferencesIo,
  type StoredPreferences,
} from "./preferences";

const ROOT = "/Users/example/Library/Application Support/dev.42ch.mstar-factory";
const PREFERENCES = `${ROOT}/preferences.json`;

function memoryIo(options: { readonly failWrite?: boolean; readonly failRename?: boolean } = {}) {
  const files = new Map<string, string>();
  const createdDirs: string[] = [];
  const renames: { readonly from: string; readonly to: string }[] = [];
  let unlinked = 0;
  const io: PreferencesIo = {
    async mkdir(path) {
      createdDirs.push(path);
    },
    async readFile(path, encoding) {
      if (encoding !== "utf8") throw new Error("expected utf8");
      const content = files.get(path);
      if (content === undefined) throw new Error("ENOENT");
      return content;
    },
    async writeFile(path, data) {
      if (options.failWrite) throw new Error("disk full");
      files.set(path, data);
    },
    async rename(from, to) {
      if (options.failRename) throw new Error("rename failed");
      const content = files.get(from);
      if (content === undefined) throw new Error("ENOENT");
      files.delete(from);
      files.set(to, content);
      renames.push({ from, to });
    },
    async unlink(path) {
      unlinked += 1;
      files.delete(path);
    },
  };
  return { io, files, createdDirs, renames, unlinked: () => unlinked };
}

test("engine-only and model preferences round-trip through a sibling temp file and rename", async () => {
  const memory = memoryIo();
  expect(await writePreferences(ROOT, { selectedEngineId: "claude" }, memory.io)).toBe(true);
  expect(memory.createdDirs).toEqual([ROOT]);
  expect(memory.renames).toHaveLength(1);
  expect(memory.renames[0].to).toBe(PREFERENCES);
  expect(memory.renames[0].from.startsWith(`${PREFERENCES}.`)).toBe(true);
  expect(memory.renames[0].from.endsWith(".tmp")).toBe(true);
  expect([...memory.files.keys()]).toEqual([PREFERENCES]);
  expect(await readPreferences(ROOT, memory.io)).toEqual({ selectedEngineId: "claude" });

  const prefs: StoredPreferences = {
    selectedEngineId: "codex",
    model: { provider: "openai", modelId: "gpt-5-codex" },
  };
  expect(await writePreferences(ROOT, prefs, memory.io)).toBe(true);
  expect(await readPreferences(ROOT, memory.io)).toEqual(prefs);
});

test("savePreferences verifies the stored record by reading it back", async () => {
  const memory = memoryIo();
  expect(await savePreferences(ROOT, { selectedEngineId: "claude" }, memory.io)).toBe(true);
  expect(await readPreferences(ROOT, memory.io)).toEqual({ selectedEngineId: "claude" });

  const failingWrite = memoryIo({ failWrite: true });
  expect(await savePreferences(ROOT, { selectedEngineId: "claude" }, failingWrite.io)).toBe(false);

  const mismatched: PreferencesIo = {
    ...memory.io,
    async readFile() {
      return JSON.stringify({ selectedEngineId: "other" });
    },
  };
  expect(await savePreferences(ROOT, { selectedEngineId: "claude" }, mismatched)).toBe(false);
});

test("a missing file, corrupt JSON or bad shape reads as null", async () => {
  const memory = memoryIo();
  expect(await readPreferences(ROOT, memory.io)).toBeNull();
  for (const raw of [
    "{not json",
    "",
    "null",
    "[]",
    '"claude"',
    "{}",
    JSON.stringify({ selectedEngineId: "" }),
    JSON.stringify({ selectedEngineId: "   " }),
    JSON.stringify({ selectedEngineId: "claude", model: null }),
    JSON.stringify({ selectedEngineId: "claude", model: {} }),
    JSON.stringify({ selectedEngineId: "claude", model: { modelId: "" } }),
    JSON.stringify({ selectedEngineId: "claude", model: { modelId: "gpt", provider: "" } }),
  ]) {
    memory.files.set(PREFERENCES, raw);
    expect(await readPreferences(ROOT, memory.io)).toBeNull();
  }
});

test("no usable data directory reads null and writes nothing", async () => {
  const memory = memoryIo();
  expect(await readPreferences(null, memory.io)).toBeNull();
  expect(await readPreferences("", memory.io)).toBeNull();
  expect(await readPreferences("relative", memory.io)).toBeNull();
  expect(await writePreferences(null, { selectedEngineId: "claude" }, memory.io)).toBe(false);
  expect(await writePreferences("relative", { selectedEngineId: "claude" }, memory.io)).toBe(false);
  expect(memory.createdDirs).toEqual([]);
  expect(memory.renames).toEqual([]);
});

test("an invalid preference is refused before any IO", async () => {
  const memory = memoryIo();
  const invalid = { selectedEngineId: "" } as StoredPreferences;
  expect(await writePreferences(ROOT, invalid, memory.io)).toBe(false);
  expect(memory.createdDirs).toEqual([]);
  expect(memory.files.size).toBe(0);
});

test("write and rename failures return false without throwing and leave no temp file", async () => {
  const failingWrite = memoryIo({ failWrite: true });
  expect(await writePreferences(ROOT, { selectedEngineId: "claude" }, failingWrite.io)).toBe(false);
  expect(failingWrite.unlinked()).toBe(1);
  expect(failingWrite.files.size).toBe(0);

  const failingRename = memoryIo({ failRename: true });
  expect(await writePreferences(ROOT, { selectedEngineId: "claude" }, failingRename.io)).toBe(false);
  expect(failingRename.unlinked()).toBe(1);
  expect(failingRename.files.size).toBe(0);
});

test("syncHcLabels round-trips as optional boolean and defaults to enabled", async () => {
  const memory = memoryIo();
  expect(isHcLabelSyncEnabled(null)).toBe(true);
  expect(isHcLabelSyncEnabled({ selectedEngineId: "claude" })).toBe(true);

  expect(
    await writePreferences(ROOT, { selectedEngineId: "claude", syncHcLabels: false }, memory.io),
  ).toBe(true);
  const disabled = await readPreferences(ROOT, memory.io);
  expect(disabled).toEqual({ selectedEngineId: "claude", syncHcLabels: false });
  expect(isHcLabelSyncEnabled(disabled)).toBe(false);

  expect(
    await writePreferences(ROOT, { selectedEngineId: "claude", syncHcLabels: true }, memory.io),
  ).toBe(true);
  const enabled = await readPreferences(ROOT, memory.io);
  expect(enabled).toEqual({ selectedEngineId: "claude", syncHcLabels: true });
  expect(isHcLabelSyncEnabled(enabled)).toBe(true);

  expect(await writePreferences(ROOT, { selectedEngineId: "claude" }, memory.io)).toBe(true);
  const bare = await readPreferences(ROOT, memory.io);
  expect(bare).toEqual({ selectedEngineId: "claude" });
  expect(Object.hasOwn(bare ?? {}, "syncHcLabels")).toBe(false);

  expect(
    await writePreferences(ROOT, { selectedEngineId: "", syncHcLabels: false }, memory.io),
  ).toBe(true);
  const preEngine = await readPreferences(ROOT, memory.io);
  expect(preEngine).toEqual({ selectedEngineId: "", syncHcLabels: false });
  expect(isHcLabelSyncEnabled(preEngine)).toBe(false);

  memory.files.set(PREFERENCES, JSON.stringify({ selectedEngineId: "" }));
  expect(await readPreferences(ROOT, memory.io)).toBeNull();

  const invalid = {
    selectedEngineId: "claude",
    syncHcLabels: "no",
  } as unknown as StoredPreferences;
  memory.files.clear();
  expect(await writePreferences(ROOT, invalid, memory.io)).toBe(false);
  memory.files.set(PREFERENCES, JSON.stringify(invalid));
  expect(await readPreferences(ROOT, memory.io)).toBeNull();
});

test("syncHcLabels rejects non-boolean values on read and write", async () => {
  const memory = memoryIo();
  for (const syncHcLabels of ["no", 1, {}]) {
    const candidate = { selectedEngineId: "claude", syncHcLabels } as unknown as StoredPreferences;
    memory.files.clear();
    expect(await writePreferences(ROOT, candidate, memory.io)).toBe(false);
    expect(memory.files.size).toBe(0);
    memory.files.set(PREFERENCES, JSON.stringify(candidate));
    expect(await readPreferences(ROOT, memory.io)).toBeNull();
  }
});
