import { expect, test } from "nsh/test";
import app from "../nsh.json";
import {
  buildSignInGuide,
  currentSignInEnvironment,
  isStandardDataDir,
  signInCommand,
  STANDARD_DATA_SUFFIX,
  type SignInEnvironment,
} from "./dsh-sign-in";

const FIXTURE_HOME = "/Users/tester";
const DATA_DIR = `${FIXTURE_HOME}/Library/Application Support/${app.id}`;
const COMMAND = `(cd "$HOME/Library/Application Support/dev.42ch.mstar-factory/foreman" && export HOME="$PWD" DSH_HOME="$PWD/dsh-home" && cd workspace && dsh web)`;

function environment(overrides: Partial<SignInEnvironment> = {}): SignInEnvironment {
  return { platform: "macos", dataDir: DATA_DIR, ...overrides };
}

test("the standard location is the exact app-id suffix with a real parent, never an account home", () => {
  expect(app.id).toBe("dev.42ch.mstar-factory");
  expect(STANDARD_DATA_SUFFIX).toBe("/Library/Application Support/dev.42ch.mstar-factory");
  expect(isStandardDataDir(DATA_DIR)).toBe(true);
  expect(isStandardDataDir(`${DATA_DIR}/`)).toBe(true);
  expect(isStandardDataDir(`/Library/Application Support/${app.id}`)).toBe(false);
  expect(isStandardDataDir(`//Library/Application Support/${app.id}`)).toBe(false);
  expect(isStandardDataDir(`${DATA_DIR}/nested`)).toBe(false);
  expect(isStandardDataDir("relative/Library/Application Support/dev.42ch.mstar-factory")).toBe(false);
});

test("only a single /Users/<name> home parent is accepted, unlike the $HOME the command expands", () => {
  const nested = (parent: string) => `${parent}/Library/Application Support/${app.id}`;
  expect(isStandardDataDir(nested("/Users/tester"))).toBe(true);
  expect(isStandardDataDir(`${nested("/Users/tester")}/`)).toBe(true);
  expect(isStandardDataDir(nested("/Users"))).toBe(false);
  expect(isStandardDataDir(nested("/Users/"))).toBe(false);
  expect(isStandardDataDir(nested("/Users/tester/container"))).toBe(false);
  expect(isStandardDataDir(nested("/Users/tester/../other"))).toBe(false);
  expect(isStandardDataDir(nested("/Users/."))).toBe(false);
  expect(isStandardDataDir(nested("/Users/.."))).toBe(false);
  expect(isStandardDataDir(nested("/private/Users/tester"))).toBe(false);
  expect(isStandardDataDir(nested("/Volumes/Data/Users/tester"))).toBe(false);
  expect(isStandardDataDir(nested("/tmp/tester"))).toBe(false);
});

test("the sign-in command uses the dedicated target through $HOME, once, inside a subshell", () => {
  const command = signInCommand(environment());
  expect(command).toBe(COMMAND);
  expect(command).not.toBe("dsh web");
  expect(command?.startsWith("(")).toBe(true);
  expect(command?.endsWith(")")).toBe(true);
  expect(command).toContain('export HOME="$PWD" DSH_HOME="$PWD/dsh-home"');
  expect(command).toContain("&& cd workspace && dsh web");
  expect(command).not.toContain(FIXTURE_HOME);
  expect(command).not.toContain("~/.dsh");
  expect(command).not.toContain("/Library/Application Support/dev.42ch.mstar-factory/foreman/Library");
});

test("a nonstandard or denied data directory yields no command", () => {
  expect(signInCommand(environment({ dataDir: "/tmp/other" }))).toBeNull();
  expect(signInCommand(environment({ dataDir: `${DATA_DIR}/nested` }))).toBeNull();
  expect(signInCommand(environment({ dataDir: `/Library/Application Support/${app.id}` }))).toBeNull();
  expect(signInCommand(environment({ dataDir: null }))).toBeNull();
  expect(signInCommand(environment({ platform: "linux" }))).toBeNull();

  const multiSegment = `/Users/tester/container/Library/Application Support/${app.id}`;
  const dotSegment = `/Users/../Library/Application Support/${app.id}`;
  for (const dataDir of [multiSegment, dotSegment]) {
    expect(signInCommand(environment({ dataDir }))).toBeNull();
    const guide = buildSignInGuide(environment({ dataDir }));
    expect(guide.steps.some((step) => step.command !== undefined)).toBe(false);
    expect(JSON.stringify(guide)).not.toContain(dataDir);
    expect(JSON.stringify(guide)).not.toContain("/Users/");
  }
});

test("the environment carries no account home to read", () => {
  const live = currentSignInEnvironment();
  expect(Object.keys(live).sort()).toEqual(["dataDir", "platform"]);
  expect("home" in live).toBe(false);
  expect(typeof live.platform).toBe("string");
  if (process.dataDir === null) {
    expect(signInCommand(live)).toBeNull();
  }
});

test("the sign-in guide carries the exact command and no account path", () => {
  const guide = buildSignInGuide(environment());
  const commands = guide.steps.flatMap((step) => (step.command === undefined ? [] : [step.command]));
  expect(commands).toEqual([signInCommand(environment())!]);
  expect(JSON.stringify(guide)).not.toContain(FIXTURE_HOME);
  expect(JSON.stringify(guide)).not.toContain("~/.dsh");

  const recovery = buildSignInGuide(environment({ dataDir: "/tmp/other" }));
  expect(recovery.steps.some((step) => step.command !== undefined)).toBe(false);
  expect(JSON.stringify(recovery)).not.toContain("/tmp/other");
  expect(JSON.stringify(recovery)).not.toContain(FIXTURE_HOME);
});
