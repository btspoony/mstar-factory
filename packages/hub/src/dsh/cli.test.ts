import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cli } from "../cli.ts";
import { dshAssertCommand, dshHomeCommand, type DshHomeSeams } from "./cli.ts";
import type { GuardOptions, GuardReport } from "./guard.ts";
import { MANAGED_HOME_MARKER, MANAGED_HOME_MARKER_TEXT, ManagedHomeError, type ManagedHome } from "./managed-home.ts";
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

const NODE = "/opt/node/bin/node";
const BASE = ["--executable", EXECUTABLE, "--dsh-home", DSH_HOME];
const REQUIRED = [...BASE, "--node", NODE];

describe("dshAssertCommand pass", () => {
  it("prints the report as one JSON object and exits 0", async () => {
    const report = passing();

    const { code, text, calls } = await run([...REQUIRED, "--json"], report);

    expect(code).toBe(0);
    expect(JSON.parse(text)).toEqual(report);
    expect(calls).toEqual([{ target: { executable: EXECUTABLE, node: NODE, dshHome: DSH_HOME }, options: {} }]);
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
    const { code, calls } = await run([...BASE, "--node", "/opt/node", "--profile", "sdk"]);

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

  it("renders retained cleanup and recovery beside the verdict in both modes", async () => {
    const report: GuardReport = {
      ok: false,
      version: DSH_PIN.version,
      profiles: [{ id: "console", ok: false }],
      violations: [
        {
          kind: "launch",
          stage: "dump",
          code: "TARGET_INVALID",
          profile: "console",
          message: "TARGET_INVALID: MATERIALIZE_FAILED: the console materialization was not confirmed reaped",
        },
      ],
      cleanup: ["/home/.guard-materialize.lock.x: not this run's acquisition; retained"],
      recovery: ["/home"],
    };

    const human = await run(REQUIRED, report);
    expect(human.code).toBe(1);
    expect(human.text).toContain("cleanup  /home/.guard-materialize.lock.x: not this run's acquisition; retained");
    expect(human.text).toContain("recovery  /home");

    const json = await run([...REQUIRED, "--json"], report);
    expect(JSON.parse(json.text)).toEqual(report);
  });

  it("escapes C0/C1 controls and line separators in every rendered field", async () => {
    const report: GuardReport = {
      ok: false,
      version: DSH_PIN.version,
      profiles: [],
      violations: [
        { kind: "launch", stage: "dump", profile: "sdk", code: "EXIT_NONZERO", message: "exit\u001b[2K\u2028spoof" },
        {
          kind: "boundary",
          profile: "console",
          rule: "console-exact-five",
          row: "tool\u0007bash",
          message: "sixth\u0085row",
        },
      ],
    };

    const { code, text } = await run(REQUIRED, report);

    expect(code).toBe(1);
    // oxlint-disable-next-line no-control-regex -- the assertion is that none survived
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/);
    expect(text).toContain("\\u001b[2K");
    expect(text).toContain("\\u2028");
    expect(text).toContain("\\u0007");
    expect(text).toContain("\\u0085");
  });
});

describe("dshAssertCommand usage", () => {
  const refused: readonly (readonly [string, readonly string[]])[] = [
    ["missing --executable", ["--dsh-home", DSH_HOME]],
    ["missing --dsh-home", ["--executable", EXECUTABLE]],
    ["relative --executable", ["--executable", "lib/bin.js", "--dsh-home", DSH_HOME]],
    ["relative --dsh-home", ["--executable", EXECUTABLE, "--dsh-home", "dsh-home"]],
    ["missing --node", BASE],
    ["relative --node", [...BASE, "--node", "node"]],
    ["empty --executable", ["--executable", "", "--dsh-home", DSH_HOME]],
    ["empty --dsh-home", ["--executable", EXECUTABLE, "--dsh-home", ""]],
    ["empty --node", [...BASE, "--node", ""]],
    ["empty --profile", [...REQUIRED, "--profile", ""]],
    ["unknown profile", [...REQUIRED, "--profile", "consolex"]],
    ["foreign flag", [...REQUIRED, "--token", "x"]],
    ["positional argument", [...REQUIRED, "extra"]],
    ["duplicate --executable", [...REQUIRED, "--executable", EXECUTABLE]],
    ["duplicate --dsh-home", [...REQUIRED, "--dsh-home", DSH_HOME]],
    ["duplicate --node", [...REQUIRED, "--node", "/opt/node"]],
    ["duplicate --profile", [...REQUIRED, "--profile", "sdk", "--profile", "sdk"]],
    ["duplicate --json", [...REQUIRED, "--json", "--json"]],
    ["empty then valid --profile", [...REQUIRED, "--profile", "", "--profile", "sdk"]],
    ["valid then empty --profile", [...REQUIRED, "--profile", "sdk", "--profile", ""]],
    ["empty then valid --node", [...BASE, "--node", "", "--node", "/opt/node"]],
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
    expect(text).toContain("usage: hub dsh assert --executable <path> --dsh-home <path> --node <path>");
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

const HOME_IDENTITY = { path: "/managed/home", dev: 12, ino: 34 };

async function runHome(
  argv: readonly string[],
  seams: DshHomeSeams = {},
): Promise<{ code: number; text: string }> {
  const chunks: string[] = [];
  const code = await dshHomeCommand(argv, (text) => chunks.push(text), seams);
  return { code, text: chunks.join("") };
}

function homeStub(closed: { count: number }): ManagedHome {
  return {
    identity: HOME_IDENTITY,
    handle: { identity: HOME_IDENTITY, fd: 3, close: () => {} },
    verify: () => {},
    close: () => {
      closed.count += 1;
    },
  };
}

describe("dshHomeCommand", () => {
  it("prints the opened identity as JSON and closes the handle", async () => {
    const closed = { count: 0 };
    let opened = 0;

    const { code, text } = await runHome(["--state-dir", "/srv/hub", "--json"], {
      resolve: () => ({ ok: true, path: HOME_IDENTITY.path, ownership: "absent" }),
      open: () => {
        opened += 1;
        return homeStub(closed);
      },
    });

    expect(code).toBe(0);
    expect(JSON.parse(text)).toEqual(HOME_IDENTITY);
    expect(opened).toBe(1);
    expect(closed.count).toBe(1);
  });

  it("prints the path without --json", async () => {
    const closed = { count: 0 };

    const { code, text } = await runHome(["--state-dir", "/srv/hub"], {
      resolve: () => ({ ok: true, path: HOME_IDENTITY.path, ownership: "marked" }),
      open: () => homeStub(closed),
    });

    expect(code).toBe(0);
    expect(text).toBe(`dsh home ${HOME_IDENTITY.path}\n`);
    expect(closed.count).toBe(1);
  });

  it("feeds MSTAR_DSH_HOME and the state directory into resolution", async () => {
    const saved = process.env.MSTAR_DSH_HOME;
    process.env.MSTAR_DSH_HOME = "/env/managed";
    const seen: (readonly [string | undefined, string])[] = [];
    const closed = { count: 0 };
    try {
      const { code } = await runHome(["--state-dir", "/srv/hub"], {
        resolve: (value, stateDir) => {
          seen.push([value, stateDir]);
          return { ok: true, path: HOME_IDENTITY.path, ownership: "absent" };
        },
        open: () => homeStub(closed),
      });

      expect(code).toBe(0);
      expect(seen).toEqual([["/env/managed", "/srv/hub"]]);
    } finally {
      if (saved === undefined) delete process.env.MSTAR_DSH_HOME;
      else process.env.MSTAR_DSH_HOME = saved;
    }
  });

  it("refuses a home aliasing the state directory without creating it", async () => {
    const base = mkdtempSync(join(os.tmpdir(), "dsh-home-refusal-"));
    const state = join(base, "state");
    mkdirSync(state);
    const saved = process.env.MSTAR_DSH_HOME;
    process.env.MSTAR_DSH_HOME = join(state, "managed");
    try {
      const { code, text } = await runHome(["--state-dir", state, "--json"]);

      expect(code).toBe(1);
      expect(JSON.parse(text).error.code).toBe("DSH_HOME_ALIASES_STATE_DIR");
      expect(existsSync(join(state, "managed"))).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.MSTAR_DSH_HOME;
      else process.env.MSTAR_DSH_HOME = saved;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("reports a managed-home open failure as one error and exits 1", async () => {
    const { code, text } = await runHome(["--state-dir", "/srv/hub", "--json"], {
      resolve: () => ({ ok: true, path: HOME_IDENTITY.path, ownership: "absent" }),
      open: () => {
        throw new ManagedHomeError("DSH_HOME_UNWRITABLE", "DSH_HOME_UNWRITABLE: publication refused");
      },
    });

    expect(code).toBe(1);
    expect(JSON.parse(text)).toEqual({
      error: { code: "DSH_HOME_UNWRITABLE", message: "DSH_HOME_UNWRITABLE: publication refused", details: {} },
    });
  });

  it("preserves cleanup residue from a failed open in both modes", async () => {
    const residue = `${HOME_IDENTITY.path} (held descriptor): close refused`;
    const message = "DSH_HOME_UNWRITABLE: publication refused";

    for (const mode of [[], ["--json"]]) {
      const { code, text } = await runHome(["--state-dir", "/srv/hub", ...mode], {
        resolve: () => ({ ok: true, path: HOME_IDENTITY.path, ownership: "absent" }),
        open: () => {
          throw new ManagedHomeError("DSH_HOME_UNWRITABLE", message, [residue]);
        },
      });

      expect(code).toBe(1);
      if (mode.length > 0) {
        expect(JSON.parse(text)).toEqual({
          error: { code: "DSH_HOME_UNWRITABLE", message, details: { cleanup: [residue] } },
        });
      } else {
        expect(text).toBe(`${message}\ncleanup: ${residue}\n`);
      }
    }
  });

  it("keeps the held descriptor and open-path cleanup residue on a failed close", async () => {
    const message = `DSH_HOME_UNWRITABLE: ${HOME_IDENTITY.path}: close refused`;
    const openResidue = `${HOME_IDENTITY.path} (temporary marker): cleanup refused`;
    const heldResidue = `${HOME_IDENTITY.path} (held descriptor): close refused`;

    for (const mode of [[], ["--json"]]) {
      const closed = { count: 0 };
      const chunks: string[] = [];
      const code = await dshHomeCommand(["--state-dir", "/srv/hub", ...mode], (text) => chunks.push(text), {
        resolve: () => ({ ok: true, path: HOME_IDENTITY.path, ownership: "absent" }),
        open: () => ({
          ...homeStub(closed),
          cleanup: [openResidue],
          close: () => {
            closed.count += 1;
            throw Object.assign(new Error("close refused"), { code: "EIO" });
          },
        }),
      });
      const text = chunks.join("");

      expect(code).toBe(1);
      expect(closed.count).toBe(1);
      if (mode.length > 0) {
        expect(JSON.parse(text)).toEqual({
          error: { code: "DSH_HOME_UNWRITABLE", message, details: { cleanup: [heldResidue, openResidue] } },
        });
      } else {
        expect(text).toBe(`${message}\ncleanup: ${heldResidue}\ncleanup: ${openResidue}\n`);
      }
    }
  });

  it("reports success-path cleanup residue with exit 0 in both modes", async () => {
    const residue = `${HOME_IDENTITY.path} (temporary marker): cleanup refused`;

    for (const mode of [[], ["--json"]]) {
      const closed = { count: 0 };
      const { code, text } = await runHome(["--state-dir", "/srv/hub", ...mode], {
        resolve: () => ({ ok: true, path: HOME_IDENTITY.path, ownership: "absent" }),
        open: () => ({ ...homeStub(closed), cleanup: [residue] }),
      });

      expect(code).toBe(0);
      expect(closed.count).toBe(1);
      if (mode.length > 0) {
        expect(JSON.parse(text)).toEqual({ ...HOME_IDENTITY, cleanup: [residue] });
      } else {
        expect(text).toBe(`dsh home ${HOME_IDENTITY.path}\ncleanup: ${residue}\n`);
      }
    }
  });

  it("requires an absolute state directory", async () => {
    const saved = process.env.MSTAR_HUB_STATE_DIR;
    delete process.env.MSTAR_HUB_STATE_DIR;
    try {
      const { code, text } = await runHome(["--json"]);

      expect(code).toBe(1);
      expect(JSON.parse(text).error.code).toBe("HUB_STATE_DIR_INVALID");
    } finally {
      if (saved !== undefined) process.env.MSTAR_HUB_STATE_DIR = saved;
    }
  });
});

describe("dshHomeCommand usage", () => {
  const refused: readonly (readonly [string, readonly string[]])[] = [
    ["relative --state-dir", ["--state-dir", "hub"]],
    ["empty --state-dir", ["--state-dir", ""]],
    ["unknown flag", ["--dsh-home", "/tmp/home"]],
    ["positional argument", ["extra"]],
    ["duplicate --state-dir", ["--state-dir", "/a", "--state-dir", "/b"]],
    ["duplicate --json", ["--json", "--json"]],
    ["missing value", ["--state-dir"]],
  ];

  it.each(refused)("refuses %s with exit 2 before resolving", async (_name, argv) => {
    let resolutions = 0;

    const { code, text } = await runHome(argv, {
      resolve: () => {
        resolutions += 1;
        return { ok: false, code: "DSH_HOME_INVALID", message: "never reached" };
      },
    });

    expect(code).toBe(2);
    expect(text).toContain("usage: hub dsh home");
    expect(resolutions).toBe(0);
  });

  it("prints the usage text and exits 0 for --help", async () => {
    const { code, text } = await runHome(["--help"]);

    expect(code).toBe(0);
    expect(text).toContain("usage: hub dsh home [--state-dir <dir>] [--json]");
  });
});

describe("hub dsh home through the root dispatcher", () => {
  it("creates, marks and reports the managed home", async () => {
    const base = mkdtempSync(join(os.tmpdir(), "dsh-home-cli-"));
    const state = join(base, "state");
    mkdirSync(state);
    const saved = process.env.MSTAR_DSH_HOME;
    const chunks: string[] = [];
    try {
      process.env.MSTAR_DSH_HOME = join(base, "managed");
      const code = await cli(["dsh", "home", "--state-dir", state, "--json"], (text) => chunks.push(text));
      const identity = JSON.parse(chunks.join("")) as { path: string };

      expect(code).toBe(0);
      expect(identity.path).toBe(join(realpathSync(base), "managed"));
      expect(statSync(identity.path).mode & 0o777).toBe(0o700);
      expect(readFileSync(join(identity.path, MANAGED_HOME_MARKER), "utf8")).toBe(MANAGED_HOME_MARKER_TEXT);
    } finally {
      if (saved === undefined) delete process.env.MSTAR_DSH_HOME;
      else process.env.MSTAR_DSH_HOME = saved;
      rmSync(base, { recursive: true, force: true });
    }
  });
});
