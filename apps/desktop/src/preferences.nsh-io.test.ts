import { expect, open, test } from "nsh/test";

const ENTRY = "./preferences.nsh-io.test-entry.tsx";
const DESKTOP = { platform: "macos", width: 800, height: 560 } as const;

test("real NSH_IO persists, rejects an impossible directory and skips onboarding on cold start", async () => {
  const app = await open(ENTRY, DESKTOP);
  await app.waitUntil(() => app.shows("id:nsh-io-result"), { timeout: 15000 });
  const resultText = app.texts().find((text) => text.startsWith("PASS:") || text.startsWith("FAIL:")) ?? "";
  expect(resultText).toBe("PASS:dataDir,roundtrip,write-failure,cold-start-skip");
});
