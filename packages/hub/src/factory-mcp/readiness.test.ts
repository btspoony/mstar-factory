import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveFactoryRuntimeContext } from "@mstar-factory/node";
import {
  acceptReadyReceipt,
  attemptReadyDir,
  createAttemptReadyDir,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_TOOL_NAME,
  readAttemptId,
  readClientReadyReceipt,
  readClosedReceipt,
  readServerReadyReceipt,
  serverReadyReceiptPath,
  writeClientReadyReceipt,
  writeClosedReceipt,
  writeServerReadyReceipt,
  acceptCarrierReady,
  acceptClosedReceipt,
  awaitCarrierReady,
  clientReadyReceiptPath,
  closedReceiptPath,
  type ReceiptExpectation,
  type ReceiptWrite,
} from "./readiness.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function factory(): { readonly factoryId: string; readonly factoryDir: string } {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "mstar-factory-mcp-ready-")));
  dirs.push(stateDir);
  const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId: "factory-1" });
  if (!resolved.ok) throw new Error(resolved.error.message);
  return resolved.value;
}

function writeReceipt(readyDir: string): "written" | "kept" | "refused" {
  return writeServerReadyReceipt({
    readyDir,
    factoryId: "factory-1",
    protocolVersion: MCP_PROTOCOL_VERSION,
    tools: [MCP_TOOL_NAME],
  });
}

const EXPECTED: ReceiptExpectation = {
  factoryId: "factory-1",
  attemptId: "episode-1:1",
  serverName: MCP_SERVER_NAME,
  protocolVersion: MCP_PROTOCOL_VERSION,
  tools: [MCP_TOOL_NAME],
};

describe("attempt readiness directory", () => {
  it("hashes the attempt id and records it, 0700 for the directory and 0600 for the file", () => {
    const { factoryDir } = factory();
    const readyDir = createAttemptReadyDir(factoryDir, "episode-1:1");

    expect(readyDir).toBe(attemptReadyDir(factoryDir, "episode-1:1"));
    expect(readyDir).toBe(
      join(factoryDir, "runtime", createHash("sha256").update("episode-1:1").digest("hex")),
    );
    expect(statSync(readyDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(readyDir, "attempt.json")).mode & 0o777).toBe(0o600);
    expect(readAttemptId(readyDir)).toBe("episode-1:1");
  });

  it("reports an unreadable or malformed attempt file as no attempt", () => {
    const { factoryDir } = factory();
    const readyDir = createAttemptReadyDir(factoryDir, "episode-1:1");
    writeFileSync(join(readyDir, "attempt.json"), JSON.stringify({ attemptId: 7 }));
    expect(readAttemptId(readyDir)).toBeNull();
    writeFileSync(join(readyDir, "attempt.json"), "not json");
    expect(readAttemptId(readyDir)).toBeNull();
  });
});

describe("writeServerReadyReceipt", () => {
  it("writes the exact attempt receipt once, mode 0600", () => {
    const { factoryDir } = factory();
    const readyDir = createAttemptReadyDir(factoryDir, "episode-1:1");

    expect(writeReceipt(readyDir)).toBe("written");
    const receipt = readServerReadyReceipt(readyDir);
    expect(receipt).toMatchObject({
      factoryId: "factory-1",
      attemptId: "episode-1:1",
      serverName: "factory",
      protocolVersion: "2025-11-25",
      tools: ["escalate_to_human"],
      readyAt: expect.any(String),
    });
    expect(acceptReadyReceipt(receipt, EXPECTED)).toEqual({ ok: true });
    expect(statSync(serverReadyReceiptPath(readyDir)).mode & 0o777).toBe(0o600);
  });

  it("keeps an identical receipt and never replaces a different one", () => {
    const { factoryDir } = factory();
    const readyDir = createAttemptReadyDir(factoryDir, "episode-1:1");
    expect(writeReceipt(readyDir)).toBe("written");
    const first = readFileSync(serverReadyReceiptPath(readyDir), "utf8");

    expect(writeReceipt(readyDir)).toBe("kept");
    expect(readFileSync(serverReadyReceiptPath(readyDir), "utf8")).toBe(first);

    writeFileSync(join(readyDir, "attempt.json"), JSON.stringify({ attemptId: "episode-1:2" }));
    expect(writeReceipt(readyDir)).toBe("refused");
    expect(readFileSync(serverReadyReceiptPath(readyDir), "utf8")).toBe(first);
  });

  it("never overwrites a malformed or extended receipt", () => {
    const { factoryDir } = factory();
    const readyDir = createAttemptReadyDir(factoryDir, "episode-1:1");
    writeFileSync(serverReadyReceiptPath(readyDir), "{not json");
    expect(writeReceipt(readyDir)).toBe("refused");
    expect(readFileSync(serverReadyReceiptPath(readyDir), "utf8")).toBe("{not json");

    const receipt = {
      factoryId: "factory-1",
      attemptId: "episode-1:1",
      serverName: "factory",
      protocolVersion: "2025-11-25",
      tools: ["escalate_to_human"],
      readyAt: new Date().toISOString(),
      extra: true,
    };
    writeFileSync(serverReadyReceiptPath(readyDir), JSON.stringify(receipt));
    expect(writeReceipt(readyDir)).toBe("refused");
    expect(readServerReadyReceipt(readyDir)).toEqual(receipt);
  });

  it("writes no receipt without an attempt id or an absolute ready directory", () => {
    const { factoryDir } = factory();
    const readyDir = attemptReadyDir(factoryDir, "episode-1:1");
    expect(writeReceipt(readyDir)).toBe("refused");
    expect(existsSync(serverReadyReceiptPath(readyDir))).toBe(false);

    expect(writeServerReadyReceipt({
      readyDir: "relative/ready",
      factoryId: "factory-1",
      protocolVersion: MCP_PROTOCOL_VERSION,
      tools: [MCP_TOOL_NAME],
    })).toBe("refused");
  });
});

describe("acceptReadyReceipt", () => {
  it("accepts only the exact factory, attempt, server, protocol, and roster", () => {
    const valid = {
      factoryId: "factory-1",
      attemptId: "episode-1:1",
      serverName: "factory",
      protocolVersion: "2025-11-25",
      tools: ["escalate_to_human"],
      readyAt: new Date().toISOString(),
    };
    const cases: readonly [string, unknown, string | null][] = [
      ["valid", valid, null],
      ["absent", null, "absent"],
      ["missing field", { factoryId: "factory-1" }, "malformed"],
      ["extra field", { ...valid, extra: 1 }, "malformed"],
      ["bad readyAt", { ...valid, readyAt: "not a date" }, "malformed"],
      ["wrong factory", { ...valid, factoryId: "factory-2" }, "wrong-factory"],
      ["wrong attempt", { ...valid, attemptId: "episode-1:2" }, "wrong-attempt"],
      ["wrong server", { ...valid, serverName: "other" }, "wrong-server"],
      ["wrong protocol", { ...valid, protocolVersion: "2024-11-05" }, "wrong-protocol"],
      ["extra tool", { ...valid, tools: ["escalate_to_human", "shell"] }, "wrong-roster"],
      ["empty roster", { ...valid, tools: [] }, "wrong-roster"],
      ["non-array roster", { ...valid, tools: "escalate_to_human" }, "wrong-roster"],
    ];

    for (const [name, value, reason] of cases) {
      const verdict = acceptReadyReceipt(value, EXPECTED);
      if (reason === null) {
        expect(verdict, name).toEqual({ ok: true });
      } else {
        expect(verdict, name).toEqual({ ok: false, reason });
      }
    }
  });
});

describe("three-receipt codec", () => {
  it("keeps the server and client proofs distinct and requires both for admission", async () => {
    const { factoryDir } = factory();
    const readyDir = createAttemptReadyDir(factoryDir, "episode-1:1");
    const input = { readyDir, factoryId: "factory-1", protocolVersion: MCP_PROTOCOL_VERSION, tools: [MCP_TOOL_NAME] };

    expect(writeServerReadyReceipt(input)).toBe("written");
    expect(readServerReadyReceipt(readyDir)).not.toBeNull();
    // The two producers write different files; one proof never stands in for the other.
    expect(readClientReadyReceipt(readyDir)).toBeNull();
    expect(acceptCarrierReady(readyDir, EXPECTED)).toEqual({ ok: false, reason: "absent" });
    await expect(awaitCarrierReady({ readyDir, expected: EXPECTED, timeoutMs: 0 })).resolves.toEqual({
      ok: false,
      reason: "absent",
    });

    expect(writeClientReadyReceipt(input)).toBe("written");
    expect(acceptCarrierReady(readyDir, EXPECTED)).toEqual({ ok: true });
  });

  it("refuses both proofs once the attempt is closed", async () => {
    const { factoryDir } = factory();
    const readyDir = createAttemptReadyDir(factoryDir, "episode-1:1");
    const input = { readyDir, factoryId: "factory-1", protocolVersion: MCP_PROTOCOL_VERSION, tools: [MCP_TOOL_NAME] };
    writeServerReadyReceipt(input);
    writeClientReadyReceipt(input);

    expect(writeClosedReceipt({ readyDir, factoryId: "factory-1", reason: "connection-lost" })).toBe("written");
    expect(readClosedReceipt(readyDir)).toMatchObject({ state: "closed", reason: "connection-lost" });
    expect(acceptClosedReceipt(readClosedReceipt(readyDir), EXPECTED)).toEqual({ ok: true });
    expect(acceptCarrierReady(readyDir, EXPECTED)).toEqual({ ok: false, reason: "closed" });
    expect(readAttemptId(readyDir)).toBe("episode-1:1");
    expect(clientReadyReceiptPath(readyDir)).not.toBe(closedReceiptPath(readyDir));
  });
});
