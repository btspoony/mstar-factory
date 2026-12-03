import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openLeaseDb, type LeaseDb } from "@mstar-factory/node/src/workspace/lease.js";
import { createBus } from "./bus.js";
import { cli } from "./cli.js";
import type { ProbeReport } from "./env-probe.js";
import { startServer, type ServerHandle } from "./server.js";
import type { ServeOptions } from "./serve.js";
import { createStore } from "./store.js";
import { generateToken, publishToken, readToken, tokenMatches } from "./token.js";

const execFileAsync = promisify(execFile);

const repos: string[] = [];
const stateDirs: string[] = [];
const dbs: LeaseDb[] = [];
const started: ServerHandle[] = [];
const files: string[] = [];

async function git(cwd: string, args: readonly string[]): Promise<void> {
  await execFileAsync("git", ["-C", cwd, ...args]);
}

/** A real repository with one commit and `ignore` as its `.gitignore` body. */
async function newRepo(ignore = ".mstar/\n"): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "mstar-cli-repo-"));
  repos.push(repo);
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await git(repo, ["config", "core.excludesFile", join(tmpdir(), "mstar-cli-no-excludes")]);
  await git(repo, ["config", "core.hooksPath", join(repo, ".git", "no-hooks")]);
  await writeFile(join(repo, ".gitignore"), ignore);
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

async function newFile(name: string, content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-cli-file-"));
  files.push(dir);
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
}

/** A hub on an ephemeral port, wired the way `dev.ts` wires it, with its `hub.token` in place. */
async function startHub(): Promise<{ readonly port: number; readonly stateDir: string }> {
  const stateDir = await mkdtemp(join(tmpdir(), "mstar-cli-state-"));
  stateDirs.push(stateDir);
  const db = openLeaseDb(stateDir);
  dbs.push(db);
  const token = generateToken();
  publishToken(stateDir, token);
  const server = await startServer({
    port: 0,
    deps: { store: createStore(), bus: createBus(), token, db, slotCap: 3, ttlMs: 60_000 },
  });
  started.push(server);
  return { port: server.port, stateDir };
}

/** Runs `body` with `MSTAR_HUB_STATE_DIR` set (or removed), then restores the caller's value. */
async function withStateDirEnv<T>(value: string | undefined, body: () => Promise<T>): Promise<T> {
  const before = process.env.MSTAR_HUB_STATE_DIR;
  if (value === undefined) delete process.env.MSTAR_HUB_STATE_DIR;
  else process.env.MSTAR_HUB_STATE_DIR = value;
  try {
    return await body();
  } finally {
    if (before === undefined) delete process.env.MSTAR_HUB_STATE_DIR;
    else process.env.MSTAR_HUB_STATE_DIR = before;
  }
}

/** Runs `body` with the process cwd moved, then restores it: the CLI resolves --repo against it. */
async function withCwd<T>(dir: string, body: () => Promise<T>): Promise<T> {
  const before = process.cwd();
  process.chdir(dir);
  try {
    return await body();
  } finally {
    process.chdir(before);
  }
}

/** Runs the CLI and returns its exit code with everything it printed as one JSON value. */
async function run(argv: readonly string[]): Promise<{ code: number; body: unknown; raw: string }> {
  let raw = "";
  const code = await cli(argv, (text) => {
    raw += text;
  });
  return { code, raw, body: JSON.parse(raw) };
}

afterEach(async () => {
  for (const server of started.splice(0)) await server.close();
  for (const db of dbs.splice(0)) db.close();
  await Promise.all(stateDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  await Promise.all(files.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  await Promise.all(
    repos.splice(0).flatMap((repo) => [
      rm(repo, { recursive: true, force: true }),
      rm(`${repo}.worktrees`, { recursive: true, force: true }),
    ]),
  );
});

// The bodies come from our own server; each reader checks the field it then reads.
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) throw new Error("body is not an object");
  return value as Record<string, unknown>;
}

function errorCodeOf(body: unknown): string {
  const error = record(record(body)["error"]);
  if (typeof error["code"] !== "string") throw new Error("body is not a domain error");
  return error["code"];
}

/** One request header as `fetch` received it; absent and unset read the same. */
function headerOf(init: RequestInit | undefined, name: string): string | undefined {
  return (init?.headers as Record<string, string> | undefined)?.[name];
}

describe("hub cli", () => {
  it("creates a factory and prints it as one JSON object", async () => {
    const { port, stateDir } = await startHub();

    const factory = await run([
      "factory",
      "create",
      "acme",
      "--port",
      String(port),
      "--state-dir",
      stateDir,
    ]);
    expect(factory.code).toBe(0);
    const body = record(factory.body);
    expect(body["name"]).toBe("acme");
    expect(typeof body["id"]).toBe("string");

    const status = await run(["status", "--port", String(port)]);
    expect(status.code).toBe(0);
    const listed = record(status.body);
    expect(listed["factories"]).toEqual([factory.body]);
    expect(listed["cells"]).toEqual([]);
    expect(listed["pending"]).toEqual([]);
  });

  it("fails a factory whose charter file cannot be read, without reaching the Hub", async () => {
    const { port } = await startHub();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      const refused = await run([
        "factory",
        "create",
        "acme",
        "--charter",
        join(tmpdir(), "mstar-cli-no-such-charter.md"),
        "--port",
        String(port),
      ]);

      expect(refused.code).toBe(1);
      expect(errorCodeOf(refused.body)).toBe("CHARTER_UNREADABLE");
      expect(fetchSpy).not.toHaveBeenCalled();

      const status = await run(["status", "--port", String(port)]);
      expect(record(status.body)["factories"]).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("treats an explicit relative --state-dir as usage before reading a charter", async () => {
    const { port } = await startHub();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    let raw = "";

    try {
      const created = await cli(
        [
          "factory",
          "create",
          "acme",
          "--charter",
          join(tmpdir(), "mstar-cli-no-such-charter.md"),
          "--state-dir",
          "relative/dir",
          "--port",
          String(port),
        ],
        (text) => {
          raw += text;
        },
      );

      expect(created).toBe(2);
      expect(raw).toContain("usage: hub factory create");
      expect(raw).toContain("--state-dir must be an absolute path");
      expect(raw.includes("CHARTER_UNREADABLE")).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("treats an explicit relative --state-dir as usage for a cell too", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    let raw = "";

    try {
      const created = await cli(
        [
          "cell",
          "create",
          "f1",
          "--repo",
          "/tmp",
          "--charter",
          join(tmpdir(), "mstar-cli-no-such-charter.md"),
          "--state-dir",
          "relative",
        ],
        (text) => {
          raw += text;
        },
      );

      expect(created).toBe(2);
      expect(raw).toContain("hub cell create <factoryId>");
      expect(raw.includes("CHARTER_UNREADABLE")).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("names an unreadable hub.token instead of leaking a stack", async () => {
    const { port } = await startHub();
    const dir = await mkdtemp(join(tmpdir(), "mstar-cli-token-dir-"));
    files.push(dir);
    // A directory where the token file belongs: reading it fails for a non-ENOENT reason.
    await mkdir(join(dir, "hub.token"));
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      const refused = await run([
        "factory",
        "create",
        "acme",
        "--port",
        String(port),
        "--state-dir",
        dir,
      ]);

      expect(refused.code).toBe(1);
      expect(errorCodeOf(refused.body)).toBe("HUB_TOKEN_UNREADABLE");
      expect(record(record(refused.body)["error"])["details"]).toEqual({ dir });
      expect(refused.raw.includes("    at ")).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("still answers CHARTER_UNREADABLE for an absolute --state-dir with a missing charter", async () => {
    const { port } = await startHub();
    const dir = await mkdtemp(join(tmpdir(), "mstar-cli-state-"));
    files.push(dir);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      const refused = await run([
        "factory",
        "create",
        "acme",
        "--charter",
        join(tmpdir(), "mstar-cli-no-such-charter.md"),
        "--state-dir",
        dir,
        "--port",
        String(port),
      ]);

      expect(refused.code).toBe(1);
      expect(errorCodeOf(refused.body)).toBe("CHARTER_UNREADABLE");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("creates a cell from a charter file and prints the READY cell", async () => {
    const { port, stateDir } = await startHub();
    const repo = await newRepo();
    const charter = await newFile("charter.md", "# charter\n");

    const factory = await run([
      "factory",
      "create",
      "acme",
      "--port",
      String(port),
      "--state-dir",
      stateDir,
    ]);
    const factoryId = record(factory.body)["id"] as string;

    const cell = await run([
      "cell",
      "create",
      factoryId,
      "--repo",
      repo,
      "--charter",
      charter,
      "--port",
      String(port),
      "--state-dir",
      stateDir,
    ]);

    expect(cell.code).toBe(0);
    const body = record(cell.body);
    expect(body["state"]).toBe("READY");
    expect(body["factoryId"]).toBe(factoryId);

    const status = await run(["status", "--port", String(port)]);
    const listed = record(status.body);
    expect(listed["factories"]).toEqual([factory.body]);
    expect(listed["cells"]).toEqual([cell.body]);
  });

  it("prints the usage line and sends nothing when --charter is missing", async () => {
    const { port } = await startHub();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    let raw = "";

    try {
      const refused = await cli(
        ["cell", "create", "f1", "--repo", "/tmp", "--port", String(port)],
        () => undefined,
      );

      expect(refused).toBe(2);
      expect(fetchSpy).not.toHaveBeenCalled();

      const printed = await cli(["cell", "create", "f1", "--repo", "/tmp"], (text) => {
        raw += text;
      });
      expect(printed).toBe(2);
      expect(raw).toContain("usage: hub factory create");
    } finally {
      // Restored even when an assertion above fails, so no later case inherits the spy.
      fetchSpy.mockRestore();
    }
  });

  it("runs when invoked through a symlinked bin path", async () => {
    // A symlinked bin is the real install shape: Node resolves the module to its real path while
    // argv[1] keeps the link, so a naive import.meta.url comparison runs nothing and exits 0.
    const dir = await mkdtemp(join(tmpdir(), "mstar-cli-bin-"));
    files.push(dir);
    const link = join(dir, "hub");
    await symlink(fileURLToPath(new URL("./cli.ts", import.meta.url)), link);

    const { stdout } = await execFileAsync(process.execPath, [link, "--help"]);

    expect(stdout).toContain("usage: hub factory create");
  });

  it("rejects a flag that belongs to another command instead of ignoring it", async () => {
    const { port } = await startHub();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    let raw = "";

    try {
      const result = await cli(
        ["factory", "create", "acme", "--repo", "/tmp", "--port", String(port)],
        (text) => {
          raw += text;
        },
      );

      expect(result).toBe(2);
      expect(raw).toContain("--repo is not a flag of `hub factory create`");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("refuses a repeated flag instead of silently keeping the last value", async () => {
    const { port } = await startHub();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    let raw = "";

    try {
      const repeatedValue = await cli(
        ["cell", "create", "f1", "--repo", "/tmp", "--repo", "/tmp", "--charter", "/tmp/charter.md", "--port", String(port)],
        (text) => {
          raw += text;
        },
      );
      expect(repeatedValue).toBe(2);
      expect(raw).toContain("usage: hub factory create");

      const repeatedValueless = await cli(["env", "probe", "--json", "--json"], () => undefined);
      expect(repeatedValueless).toBe(2);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("resolves a relative --repo in the caller's directory before sending", async () => {
    const { port, stateDir } = await startHub();
    const repo = await newRepo();
    const charter = await newFile("charter.md", "# charter\n");
    const factory = await run([
      "factory",
      "create",
      "acme",
      "--port",
      String(port),
      "--state-dir",
      stateDir,
    ]);
    const factoryId = record(factory.body)["id"] as string;

    // The caller's cwd is not the Hub's: a relative `--repo` must leave as an absolute path, or
    // the Hub would resolve it against *its own* checkout and land in the wrong repository.
    const created = await withCwd(repo, () =>
      run([
        "cell",
        "create",
        factoryId,
        "--repo",
        ".",
        "--charter",
        charter,
        "--port",
        String(port),
        "--state-dir",
        stateDir,
      ]),
    );

    expect(created.code).toBe(0);
    const cell = record(created.body);
    // `/var` is a symlink to `/private/var` on macOS; both sides are compared real.
    expect(realpathSync(String(cell["repoPath"]))).toBe(realpathSync(repo));
    expect(cell["state"]).toBe("READY");
  });

  it("prints one aligned line per probe and exits 1 when a judged probe fails", async () => {
    const report: ProbeReport = {
      ok: false,
      probes: [
        { id: "node", status: "pass", version: "24.22.3", found: true, required: "24.22.3" },
        { id: "pnpm", status: "pass", version: "12.21.0", found: true, required: "12.21.0" },
        {
          id: "hc",
          status: "fail",
          version: null,
          found: false,
          required: "0.1.22",
          reason: { code: "NOT_FOUND", message: "hc not found on PATH; >= 0.1.22 required" },
        },
        { id: "dsh", status: "reported", version: "0.2.2", found: true, required: null },
      ],
    };

    let raw = "";
    const code = await cli(["env", "probe"], (text) => {
      raw += text;
    }, () => report);

    expect(code).toBe(1);
    expect(raw).toBe(
      [
        "node  24.22.3  pass      >= 24.22.3",
        "pnpm  12.21.0  pass      >= 12.21.0",
        "hc    -        fail      NOT_FOUND: hc not found on PATH; >= 0.1.22 required",
        "dsh   0.2.2    reported",
        "",
      ].join("\n"),
    );
  });

  it("renders a reported dsh reason without changing the exit code", async () => {
    const report: ProbeReport = {
      ok: true,
      probes: [
        { id: "node", status: "pass", version: "24.22.3", found: true, required: "24.22.3" },
        { id: "pnpm", status: "pass", version: "12.21.0", found: true, required: "12.21.0" },
        { id: "hc", status: "pass", version: "0.1.22", found: true, required: "0.1.22" },
        {
          id: "dsh",
          status: "reported",
          version: null,
          found: false,
          required: null,
          reason: { code: "NOT_FOUND", message: "dsh not found on PATH" },
        },
      ],
    };

    let raw = "";
    const code = await cli(["env", "probe"], (text) => {
      raw += text;
    }, () => report);

    // dsh never decides `ok`: a missing dsh is still a passing report, and the CLI shows why.
    expect(code).toBe(0);
    expect(raw).toContain("dsh");
    expect(raw).toContain("reported");
    expect(raw).toContain("NOT_FOUND: dsh not found on PATH");
  });

  it("prints the report object for --json and exits 0 when every judged probe passes", async () => {
    const report: ProbeReport = {
      ok: true,
      probes: [
        { id: "node", status: "pass", version: "24.22.3", found: true, required: "24.22.3" },
        { id: "pnpm", status: "pass", version: "12.21.0", found: true, required: "12.21.0" },
        { id: "hc", status: "pass", version: "0.1.22", found: true, required: "0.1.22" },
        { id: "dsh", status: "reported", version: "0.2.2", found: true, required: null },
      ],
    };

    let raw = "";
    const code = await cli(["env", "probe", "--json"], (text) => {
      raw += text;
    }, () => report);

    expect(code).toBe(0);
    expect(JSON.parse(raw)).toEqual(report);
  });

  it("takes --json as a valueless flag instead of consuming the next flag", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    let raw = "";

    try {
      const code = await cli(
        ["env", "probe", "--json", "--port", "4270"],
        (text) => {
          raw += text;
        },
        () => {
          throw new Error("the probe must not run when a flag is refused");
        },
      );

      // `--port` is refused for `env probe`; had `--json` swallowed it, the usage error would not name it.
      expect(code).toBe(2);
      expect(raw).toContain("--port is not a flag of `hub env probe`");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("exits 1 with the domain error when the landing is refused", async () => {
    const { port, stateDir } = await startHub();
    // A repo that does not ignore .mstar/ cannot receive a charter, so the landing is refused.
    const repo = await newRepo("");
    const charter = await newFile("charter.md", "# charter\n");

    const factory = await run([
      "factory",
      "create",
      "acme",
      "--port",
      String(port),
      "--state-dir",
      stateDir,
    ]);
    const factoryId = record(factory.body)["id"] as string;

    const refused = await run([
      "cell",
      "create",
      factoryId,
      "--repo",
      repo,
      "--charter",
      charter,
      "--port",
      String(port),
      "--state-dir",
      stateDir,
    ]);

    expect(refused.code).toBe(1);
    expect(errorCodeOf(refused.body)).toBe("LANDING_FAILED");
  });

  it("sends the state-dir bearer on POST and none on status", async () => {
    const { port, stateDir } = await startHub();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      const created = await run([
        "factory",
        "create",
        "acme",
        "--port",
        String(port),
        "--state-dir",
        stateDir,
      ]);
      expect(created.code).toBe(0);
      // A boolean, so a failing report cannot print the bearer this process just read.
      const sent = headerOf(fetchSpy.mock.calls[0]?.[1], "authorization");
      expect(sent !== undefined && tokenMatches(readToken(stateDir) ?? "", sent)).toBe(true);

      const status = await run(["status", "--port", String(port)]);
      expect(status.code).toBe(0);
      expect(headerOf(fetchSpy.mock.calls[1]?.[1], "authorization")).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("uses MSTAR_HUB_STATE_DIR when --state-dir is absent", async () => {
    const { port, stateDir } = await startHub();

    const created = await withStateDirEnv(stateDir, () =>
      run(["factory", "create", "acme", "--port", String(port)]),
    );

    expect(created.code).toBe(0);
    expect(record(created.body)["name"]).toBe("acme");
  });

  it("refuses without a hub.token, exit 1, and sends nothing", async () => {
    const empty = await mkdtemp(join(tmpdir(), "mstar-cli-empty-"));
    stateDirs.push(empty);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      const refused = await run(["factory", "create", "acme", "--state-dir", empty]);

      expect(refused.code).toBe(1);
      expect(errorCodeOf(refused.body)).toBe("HUB_TOKEN_MISSING");
      expect(record(record(refused.body)["error"])["details"]).toEqual({ dir: empty });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("refuses a non-absolute --state-dir as a usage error", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    let raw = "";

    try {
      const code = await cli(["factory", "create", "acme", "--state-dir", "relative/dir"], (text) => {
        raw += text;
      });

      expect(code).toBe(2);
      expect(raw).toContain("--state-dir must be an absolute path");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("reports HUB_STATE_DIR_INVALID when no state dir is configured", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      const refused = await withStateDirEnv(undefined, () =>
        run(["factory", "create", "acme", "--port", "4270"]),
      );

      expect(refused.code).toBe(1);
      expect(errorCodeOf(refused.body)).toBe("HUB_STATE_DIR_INVALID");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("emits the Hub's 401 body verbatim and exits 1", async () => {
    const { port, stateDir } = await startHub();
    // A stale token: the CLI sends it, the Hub refuses, and the refusal is what the caller sees.
    await writeFile(join(stateDir, "hub.token"), "not-the-token\n");

    const refused = await run([
      "factory",
      "create",
      "acme",
      "--port",
      String(port),
      "--state-dir",
      stateDir,
    ]);

    expect(refused.code).toBe(1);
    expect(errorCodeOf(refused.body)).toBe("UNAUTHORIZED");
    expect(record(record(refused.body)["error"])["message"]).toBe(
      "missing or invalid bearer token",
    );
  });
});

describe("hub serve", () => {
  const probe = (): ProbeReport => ({ ok: true, probes: [] });

  it("calls the serve seam with assertRuntime true and returns its code", async () => {
    let received: ServeOptions | undefined;
    const serve = async (options: ServeOptions): Promise<number> => {
      received = options;
      return 7;
    };

    expect(await cli(["serve"], () => undefined, probe, serve)).toBe(7);
    expect(received).toEqual({ assertRuntime: true });
  });

  it("refuses a --port flag and never calls the seam", async () => {
    const serve = vi.fn(async () => 0);
    const out: string[] = [];

    expect(await cli(["serve", "--port", "4270"], (text) => out.push(text), probe, serve)).toBe(2);
    expect(serve).not.toHaveBeenCalled();
    expect(out.join("")).toContain("not a flag of `hub serve`");
  });

  it("refuses a positional and never calls the seam", async () => {
    const serve = vi.fn(async () => 0);

    expect(await cli(["serve", "extra"], () => undefined, probe, serve)).toBe(2);
    expect(serve).not.toHaveBeenCalled();
  });

  it("lists hub serve in --help", async () => {
    const out: string[] = [];

    expect(await cli(["--help"], (text) => out.push(text), probe)).toBe(0);
    expect(out.join("")).toContain("hub serve");
  });
});
