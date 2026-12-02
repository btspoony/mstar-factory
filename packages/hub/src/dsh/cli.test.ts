import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { dshAssertCommand } from "./cli.ts";
import type { GuardOptions, GuardReport } from "./guard.ts";
import { DSH_PIN, PROFILE_IDS, type DshTarget } from "./pin.ts";

const EXECUTABLE = "/opt/dsh/lib/bin.js";
const DSH_HOME = "/tmp/dsh-home";

interface Call {
  readonly target: DshTarget;
  readonly options: GuardOptions | undefined;
}

function passing(): GuardReport {
  return {
    ok: true,
    version: DSH_PIN.version,
    profiles: PROFILE_IDS.map((id) => ({ id, ok: true })),
    violations: [],
  };
}

async function run(argv: readonly string[], report: GuardReport = passing()): Promise<{ code: number; text: string; calls: Call[] }> {
  const calls: Call[] = [];
  const chunks: string[] = [];
  const code = await dshAssertCommand(
    argv,
    (text) => chunks.push(text),
    async (target, options) => {
      calls.push({ target, options });
      return report;
    },
  );
  return { code, text: chunks.join(""), calls };
}

const REQUIRED = ["--executable", EXECUTABLE, "--dsh-home", DSH_HOME];

describe("dshAssertCommand pass", () => {
  it("prints the report as one JSON object and exits 0", async () => {
    const report = passing();

    const { code, text, calls } = await run([...REQUIRED, "--json"], report);

    expect(code).toBe(0);
    expect(JSON.parse(text)).toEqual(report);
    expect(calls).toEqual([{ target: { executable: EXECUTABLE, dshHome: DSH_HOME }, options: {} }]);
  });

  it("prints one aligned line per profile without --json", async () => {
    const { code, text } = await run(REQUIRED);

    expect(code).toBe(0);
    expect(text.split("\n")[0]).toBe(`dsh ${DSH_PIN.version} pass 3/3 profiles`);
    expect(text).toMatch(new RegExp(`^headless\\s+${DSH_PIN.version}\\s+pass$`, "m"));
    expect(text).toMatch(new RegExp(`^sdk\\s+${DSH_PIN.version}\\s+pass$`, "m"));
    expect(text).toMatch(new RegExp(`^console\\s+${DSH_PIN.version}\\s+pass$`, "m"));
  });

  it("forwards --node and a single --profile to the guard", async () => {
    const { code, calls } = await run([...REQUIRED, "--node", "/opt/node", "--profile", "sdk"]);

    expect(code).toBe(0);
    expect(calls).toEqual([
      { target: { executable: EXECUTABLE, dshHome: DSH_HOME, node: "/opt/node" }, options: { profiles: ["sdk"] } },
    ]);
  });
});

describe("dshAssertCommand violations", () => {
  it("exits 1 naming the expected and found version", async () => {
    const report: GuardReport = {
      ok: false,
      version: "0.2.2-rc.5",
      profiles: [],
      violations: [{ kind: "version", expected: DSH_PIN.version, found: "0.2.2-rc.5" }],
    };

    const { code, text } = await run(REQUIRED, report);

    expect(code).toBe(1);
    expect(text).toContain(`expected ${DSH_PIN.version}`);
    expect(text).toContain("found 0.2.2-rc.5");
  });

  it("names every kind of violation on its own line", async () => {
    const report: GuardReport = {
      ok: false,
      version: DSH_PIN.version,
      profiles: PROFILE_IDS.map((id) => ({ id, ok: false })),
      violations: [
        { kind: "launch", stage: "dump", profile: "sdk", code: "EXIT_NONZERO", message: "exit 1" },
        { kind: "snapshot", profile: "headless", path: "rows[0].disabled", expected: true, found: false },
        { kind: "boundary", profile: "console", rule: "console-exact-five", row: "tool-bash", message: "sixth row" },
        { kind: "snapshot_pin", expected: DSH_PIN.version, found: "0.2.2-rc.5" },
      ],
    };

    const { code, text } = await run(REQUIRED, report);

    expect(code).toBe(1);
    expect(text).toMatch(/launch\s+sdk\s+dump:EXIT_NONZERO\s+exit 1/);
    expect(text).toMatch(/snapshot\s+headless\s+rows\[0\]\.disabled\s+expected true found false/);
    expect(text).toMatch(/boundary\s+console\s+tool-bash\s+console-exact-five: sixth row/);
    expect(text).toMatch(new RegExp(`snapshot_pin\\s+expected ${DSH_PIN.version} found 0\\.2\\.2-rc\\.5`));
  });
});

describe("dshAssertCommand usage", () => {
  const refused: readonly (readonly [string, readonly string[]])[] = [
    ["missing --executable", ["--dsh-home", DSH_HOME]],
    ["missing --dsh-home", ["--executable", EXECUTABLE]],
    ["relative --executable", ["--executable", "lib/bin.js", "--dsh-home", DSH_HOME]],
    ["relative --dsh-home", ["--executable", EXECUTABLE, "--dsh-home", "dsh-home"]],
    ["relative --node", [...REQUIRED, "--node", "node"]],
    ["empty --executable", ["--executable", "", "--dsh-home", DSH_HOME]],
    ["empty --dsh-home", ["--executable", EXECUTABLE, "--dsh-home", ""]],
    ["empty --node", [...REQUIRED, "--node", ""]],
    ["empty --profile", [...REQUIRED, "--profile", ""]],
    ["unknown profile", [...REQUIRED, "--profile", "consolex"]],
    ["foreign flag", [...REQUIRED, "--token", "x"]],
    ["positional argument", [...REQUIRED, "extra"]],
    ["duplicate --executable", [...REQUIRED, "--executable", EXECUTABLE]],
    ["duplicate --dsh-home", [...REQUIRED, "--dsh-home", DSH_HOME]],
    ["duplicate --node", [...REQUIRED, "--node", "/opt/node", "--node", "/opt/node"]],
    ["duplicate --profile", [...REQUIRED, "--profile", "sdk", "--profile", "sdk"]],
    ["duplicate --json", [...REQUIRED, "--json", "--json"]],
    ["empty then valid --profile", [...REQUIRED, "--profile", "", "--profile", "sdk"]],
    ["valid then empty --profile", [...REQUIRED, "--profile", "sdk", "--profile", ""]],
    ["empty then valid --node", [...REQUIRED, "--node", "", "--node", "/opt/node"]],
    ["valid then empty --dsh-home", ["--executable", EXECUTABLE, "--dsh-home", DSH_HOME, "--dsh-home", ""]],
  ];

  it.each(refused)("refuses %s with exit 2 before asserting", async (_name, argv) => {
    const { code, text, calls } = await run(argv);

    expect(code).toBe(2);
    expect(text).toContain("usage: hub dsh assert");
    expect(calls).toEqual([]);
  });

  it("never repeats a supplied argument in the diagnostic", async () => {
    const credential = "sk-live-9f8e7d6c";
    const variants: readonly (readonly string[])[] = [
      ["--profile", credential, ...REQUIRED],
      [...REQUIRED, `--token=${credential}`, credential],
      [...REQUIRED, credential],
      [...REQUIRED, "--profile", "", "--profile", credential],
    ];

    for (const argv of variants) {
      const { code, text, calls } = await run(argv);

      expect(code).toBe(2);
      expect(text).not.toContain(credential);
      expect(calls).toEqual([]);
    }
  });

  it("prints the usage text and exits 0 for --help", async () => {
    const { code, text, calls } = await run(["--help"]);

    expect(code).toBe(0);
    expect(text).toContain("usage: hub dsh assert --executable <path> --dsh-home <path>");
    expect(calls).toEqual([]);
  });
});

describe("dshAssertCommand output boundary", () => {
  it("redacts a sentinel report in both modes and keeps the version line", async () => {
    const sk = `sk-${"A".repeat(24)}`;
    const report: GuardReport = {
      ok: false,
      version: "0.2.3-alpha.1",
      profiles: [],
      violations: [
        { kind: "version", expected: DSH_PIN.version, found: "0.2.3-alpha.1" },
        { kind: "launch", stage: "version", code: "EXIT_NONZERO", message: `boom ${sk}` },
      ],
    };

    for (const mode of [[], ["--json"]]) {
      const { code, text } = await run([...REQUIRED, ...mode], report);

      expect(code).toBe(1);
      expect(text).not.toContain(sk);
      if (mode.length === 0) {
        expect(text).toContain(`version  expected ${DSH_PIN.version} found 0.2.3-alpha.1`);
      } else {
        expect(JSON.parse(text)).toMatchObject({ ok: false });
      }
    }
  });

  it("renders a rejected assert as one ASSERT_FAILED report with no sentinel and no stack trace", async () => {
    const token = randomBytes(32).toString("base64url");
    const bearer = `Bearer ${"b".repeat(24)}`;
    const stderr: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      stderr.push(args.map(String).join(" "));
    });
    try {
      for (const mode of [[], ["--json"]]) {
        const chunks: string[] = [];
        const code = await dshAssertCommand(
          [...REQUIRED, ...mode],
          (text) => chunks.push(text),
          async () => {
            throw new Error(`sentinel ${token} ${bearer}`);
          },
        );
        const text = chunks.join("");

        expect(code).toBe(1);
        expect(text).not.toContain(token);
        expect(text).not.toContain(bearer);
        expect(text).toContain("ASSERT_FAILED");
        if (mode.length === 0) {
          expect(text).toContain("launch  -  version:ASSERT_FAILED");
        } else {
          const report = JSON.parse(text) as GuardReport;
          expect(report.violations).toEqual([
            { kind: "launch", stage: "version", code: "ASSERT_FAILED", message: expect.stringContaining("ASSERT_FAILED: sentinel") },
          ]);
        }
      }
      expect(stderr).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("dshAssertCommand path-aware redaction", () => {
  it("redacts a secret-named scalar drift in both modes", async () => {
    const report: GuardReport = {
      ok: false,
      version: DSH_PIN.version,
      profiles: [{ id: "headless", ok: false }],
      violations: [
        {
          kind: "snapshot",
          profile: "headless",
          path: "[timer].config.apiKey",
          expected: undefined,
          found: "sentinel-value-0123456789",
        },
      ],
    };

    for (const mode of [[], ["--json"]]) {
      const { code, text } = await run([...REQUIRED, ...mode], report);

      expect(code).toBe(1);
      expect(text).not.toContain("sentinel-value-0123456789");
      expect(text).toContain("[redacted]");
      if (mode.length > 0) expect(() => JSON.parse(text)).not.toThrow();
    }
  });
});
