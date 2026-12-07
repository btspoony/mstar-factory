import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { mcpClientEntryOf } from "./pinned-runtime.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("pinned runtime", () => {
  it("refuses an installation that does not ship the MCP client with a controlled diagnostic", () => {
    const dir = mkdtempSync(join(tmpdir(), "mstar-pinned-runtime-"));
    dirs.push(dir);
    const executable = join(dir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
    mkdirSync(dirname(executable), { recursive: true });
    writeFileSync(executable, "");
    expect(() => mcpClientEntryOf(executable)).toThrow(
      `the pinned runtime at ${executable} does not ship @deepseek-ai/dsh-mcp-client`,
    );
  });
});
