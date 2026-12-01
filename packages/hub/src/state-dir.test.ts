import { describe, expect, it } from "vitest";
import { TOKEN_FILE, resolveStateDir } from "./state-dir.js";

describe("hub state dir", () => {
  it("takes an absolute path as given", () => {
    expect(resolveStateDir("/var/lib/mstar/hub")).toEqual({ ok: true, dir: "/var/lib/mstar/hub" });
  });

  it.each([undefined, "", "relative/dir", "."])(
    "refuses %s with HUB_STATE_DIR_INVALID",
    (value) => {
      const resolved = resolveStateDir(value);

      expect(resolved.ok).toBe(false);
      if (resolved.ok) return;
      expect(resolved.code).toBe("HUB_STATE_DIR_INVALID");
      expect(resolved.message).toContain("absolute path");
    },
  );

  it("names the token beside the lease DB", () => {
    expect(TOKEN_FILE).toBe("hub.token");
  });
});
