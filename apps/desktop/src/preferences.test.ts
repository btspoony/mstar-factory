import { expect, test } from "nsh/test";
import {
  clearPreferences,
  readPreferences,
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

test("an engine-only preference round-trips through a sibling temp file and rename", async () => {
  const memory = memoryIo();
  expect(await writePreferences(ROOT, { selectedEngineId: "claude" }, memory.io)).toBe(true);
  expect(memory.createdDirs).toEqual([ROOT]);
  expect(memory.renames).toHaveLength(1);
  expect(memory.renames[0].to).toBe(PREFERENCES);
  expect(memory.renames[0].from).toBe(`${PREFERENCES}.${memory.renames[0].from.slice(PREFERENCES.length + 1)}`);
  expect(memory.renames[0].from.endsWith(".tmp")).toBe(true);
  expect([...memory.files.keys()]).toEqual([PREFERENCES]);
  expect(await readPreferences(ROOT, memory.io)).toEqual({ selectedEngineId: "claude" });
});

test("a model provider and modelId round-trip alongside the engine", async () => {
  const prefs: StoredPreferences = {
    selectedEngineId: "codex",
    model: { provider: "openai", modelId: "gpt-5-codex" },
  };
  const memory = memoryIo();
  expect(await writePreferences(ROOT, prefs, memory.io)).toBe(true);
  expect(await readPreferences(ROOT, memory.io)).toEqual(prefs);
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

test("clearPreferences clears the stored preference and is harmless without a file", async () => {
  const memory = memoryIo();
  expect(await clearPreferences(ROOT, memory.io)).toBe(true);
  expect(await readPreferences(ROOT, memory.io)).toBeNull();

  expect(await writePreferences(ROOT, { selectedEngineId: "claude" }, memory.io)).toBe(true);
  expect(await clearPreferences(ROOT, memory.io)).toBe(true);
  expect(await readPreferences(ROOT, memory.io)).toBeNull();

  expect(await clearPreferences(null, memory.io)).toBe(false);
  expect(await clearPreferences("relative", memory.io)).toBe(false);
  const failing = memoryIo({ failWrite: true });
  expect(await clearPreferences(ROOT, failing.io)).toBe(false);
});
