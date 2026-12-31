import { Text, View, mount, signal } from "nsh";
import { Window } from "nsh/desktop";
import { writeFile } from "fs/promises";
import { startupView } from "./app-startup";
import { readPreferences, writePreferences, type StoredPreferences } from "./preferences";

const result = signal<string | null>(null);

async function runChecks(): Promise<string> {
  const dataDir = process.dataDir;
  if (dataDir === null || dataDir === "") return "FAIL:process.dataDir is null";
  try {
    const root = `${dataDir}/preferences-nsh-io-roundtrip`;
    const prefs: StoredPreferences = {
      selectedEngineId: "codex",
      model: { provider: "openai", modelId: "gpt-5-codex" },
      syncHcLabels: false,
    };
    if (!(await writePreferences(root, prefs))) return "FAIL:writePreferences returned false";
    const read = await readPreferences(root);
    if (JSON.stringify(read) !== JSON.stringify(prefs)) {
      return `FAIL:roundtrip mismatch ${JSON.stringify(read)}`;
    }

    const blocker = `${dataDir}/preferences-nsh-io-blocker`;
    await writeFile(blocker, "not a directory");
    const written = await writePreferences(blocker, { selectedEngineId: "claude" });
    if (written !== false) return `FAIL:write failure returned ${String(written)}`;

    const saved = await readPreferences(root);
    if (startupView(saved) !== "console") {
      return `FAIL:cold start did not skip onboarding (${startupView(saved)})`;
    }
    const emptyView = startupView({ selectedEngineId: "", syncHcLabels: false });
    if (emptyView !== "onboarding") {
      return `FAIL:empty engine did not open onboarding (${emptyView})`;
    }
    return "PASS:dataDir,roundtrip,write-failure,cold-start-skip";
  } catch (error) {
    return `FAIL:threw ${error instanceof Error ? error.message : String(error)}`;
  }
}

mount(() => (
  <Window id="nsh-io-test" title="NSH_IO preferences test" defaultSize={{ width: 800, height: 560 }} minSize={{ width: 800, height: 560 }}>
    <View class="h-full flex-col bg-surface font-sans p-4">
      {result() === null ? (
        <Text class="text-(length:--text-label) text-ink-dim">running</Text>
      ) : (
        <Text testID="nsh-io-result" class="text-(length:--text-label) text-ink">{result() ?? ""}</Text>
      )}
    </View>
  </Window>
));

void runChecks().then((value) => result.set(value));
