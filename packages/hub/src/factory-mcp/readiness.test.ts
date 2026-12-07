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
  readLandingNs,
  readReadyReceipt,
  readyLandingPath,
  readyReceiptPath,
  writeReadyReceipt,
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

function writeReceipt(readyDir: string): ReceiptWrite {
  return writeReadyReceipt({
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

describe("writeReadyReceipt", () => {
  it("writes the exact attempt receipt once, mode 0600", () => {
    const { factoryDir } = factory();
    const readyDir = createAttemptReadyDir(factoryDir, "episode-1:1");

    expect(writeReceipt(readyDir)).toBe("written");
    const receipt = readReadyReceipt(readyDir);
    expect(receipt).toMatchObject({
      factoryId: "factory-1",
      attemptId: "episode-1:1",
      serverName: "factory",
      protocolVersion: "2025-11-25",
      tools: ["escalate_to_human"],
      readyAt: expect.any(String),
    });
    expect(acceptReadyReceipt(receipt, EXPECTED)).toEqual({ ok: true });
    expect(statSync(readyReceiptPath(readyDir)).mode & 0o777).toBe(0o600);
  });

  it("keeps an identical receipt and never replaces a different one", () => {
    const { factoryDir } = factory();
    const readyDir = createAttemptReadyDir(factoryDir, "episode-1:1");
    expect(writeReceipt(readyDir)).toBe("written");
    const first = readFileSync(readyReceiptPath(readyDir), "utf8");

    expect(writeReceipt(readyDir)).toBe("kept");
    expect(readFileSync(readyReceiptPath(readyDir), "utf8")).toBe(first);

    writeFileSync(join(readyDir, "attempt.json"), JSON.stringify({ attemptId: "episode-1:2" }));
    expect(writeReceipt(readyDir)).toBe("refused");
    expect(readFileSync(readyReceiptPath(readyDir), "utf8")).toBe(first);
  });

  it("never overwrites a malformed or extended receipt", () => {
    const { factoryDir } = factory();
    const readyDir = createAttemptReadyDir(factoryDir, "episode-1:1");
    writeFileSync(readyReceiptPath(readyDir), "{not json");
    expect(writeReceipt(readyDir)).toBe("refused");
    expect(readFileSync(readyReceiptPath(readyDir), "utf8")).toBe("{not json");

    const receipt = {
      factoryId: "factory-1",
      attemptId: "episode-1:1",
      serverName: "factory",
      protocolVersion: "2025-11-25",
      tools: ["escalate_to_human"],
      readyAt: new Date().toISOString(),
      extra: true,
    };
    writeFileSync(readyReceiptPath(readyDir), JSON.stringify(receipt));
    expect(writeReceipt(readyDir)).toBe("refused");
    expect(readReadyReceipt(readyDir)).toEqual(receipt);
  });

  it("publishes the landing proof only after the receipt", () => {
    const { factoryDir } = factory();
    const readyDir = createAttemptReadyDir(factoryDir, "episode-1:1");
    expect(existsSync(readyLandingPath(readyDir))).toBe(false);

    expect(writeReceipt(readyDir)).toBe("written");

    const proof = JSON.parse(readFileSync(readyLandingPath(readyDir), "utf8")) as Record<string, unknown>;
    expect(proof).toEqual({
      factoryId: "factory-1",
      attemptId: "episode-1:1",
      serverName: MCP_SERVER_NAME,
      protocolVersion: MCP_PROTOCOL_VERSION,
      landedNs: expect.stringMatching(/^[0-9]+$/),
    });
    expect(statSync(readyLandingPath(readyDir)).mode & 0o777).toBe(0o600);
    expect(readLandingNs(readyDir, EXPECTED)).toBe(BigInt(proof.landedNs as string));
  });

  it("refuses a landing proof that is absent, partial, or another attempt's", () => {
    const { factoryDir } = factory();
    const readyDir = createAttemptReadyDir(factoryDir, "episode-1:1");
    expect(readLandingNs(readyDir, EXPECTED)).toBeNull();

    writeFileSync(readyLandingPath(readyDir), JSON.stringify({ landedNs: "1" }));
    expect(readLandingNs(readyDir, EXPECTED)).toBeNull();

    writeFileSync(
      readyLandingPath(readyDir),
      JSON.stringify({
        factoryId: "factory-1",
        attemptId: "episode-1:2",
        serverName: MCP_SERVER_NAME,
        protocolVersion: MCP_PROTOCOL_VERSION,
        landedNs: "1",
      }),
    );
    expect(readLandingNs(readyDir, EXPECTED)).toBeNull();

    writeFileSync(readyLandingPath(readyDir), "{not json");
    expect(readLandingNs(readyDir, EXPECTED)).toBeNull();
  });

  it("reports a published receipt whose landing proof failed as unproven, never as unwritten", () => {
    const { factoryDir } = factory();
    const readyDir = createAttemptReadyDir(factoryDir, "episode-1:1");
    // A directory at the proof's path makes its link fail after the receipt is already published.
    mkdirSync(readyLandingPath(readyDir));

    expect(writeReceipt(readyDir)).toBe("unproven");
    expect(acceptReadyReceipt(readReadyReceipt(readyDir), EXPECTED)).toEqual({ ok: true });
    expect(readLandingNs(readyDir, EXPECTED)).toBeNull();

    // The same attempt again keeps the receipt and still reports only the missing proof.
    expect(writeReceipt(readyDir)).toBe("unproven");
  });

  it("reports unproven when the landing proof's staging file cannot be written", () => {
    const { factoryDir } = factory();
    const readyDir = createAttemptReadyDir(factoryDir, "episode-1:1");
    // A directory where the staging file goes makes `writeFileSync` fail (EISDIR/ENOTDIR/EACCES)
    // after the receipt is published, exactly like a full or read-only filesystem.
    mkdirSync(`${readyLandingPath(readyDir)}.${process.pid}.tmp`, { recursive: true });

    expect(writeReceipt(readyDir)).toBe("unproven");
    expect(acceptReadyReceipt(readReadyReceipt(readyDir), EXPECTED)).toEqual({ ok: true });
    expect(readLandingNs(readyDir, EXPECTED)).toBeNull();
  });

  it("writes no receipt without an attempt id or an absolute ready directory", () => {
    const { factoryDir } = factory();
    const readyDir = attemptReadyDir(factoryDir, "episode-1:1");
    expect(writeReceipt(readyDir)).toBe("refused");
    expect(existsSync(readyReceiptPath(readyDir))).toBe(false);

    expect(writeReadyReceipt({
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
