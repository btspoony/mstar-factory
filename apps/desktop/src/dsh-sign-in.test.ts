import { expect, test } from "nsh/test";
import app from "../nsh.json";
import {
  buildSignInGuide,
  currentSignInEnvironment,
  signInCommand,
  standardDataDir,
  SIGN_IN_HEADING,
  type SignInEnvironment,
} from "./dsh-sign-in";

const HOME = "/Users/tester";
const DATA_DIR = `${HOME}/Library/Application Support/${app.id}`;

function environment(overrides: Partial<SignInEnvironment> = {}): SignInEnvironment {
  return { platform: "macos", dataDir: DATA_DIR, home: HOME, ...overrides };
}

test("the standard location is the app id under the macOS application-support home", () => {
  expect(app.id).toBe("dev.42ch.mstar-factory");
  expect(standardDataDir(HOME)).toBe(`${HOME}/Library/Application Support/dev.42ch.mstar-factory`);
  expect(standardDataDir(`${HOME}/`)).toBe(`${HOME}/Library/Application Support/dev.42ch.mstar-factory`);
});

test("the sign-in command uses the dedicated target through $HOME and runs only after cd", () => {
  const command = signInCommand(environment());
  expect(command).toBe(
    `cd "$HOME/Library/Application Support/dev.42ch.mstar-factory/foreman/workspace" && ` +
      `HOME="$HOME/Library/Application Support/dev.42ch.mstar-factory/foreman" ` +
      `DSH_HOME="$HOME/Library/Application Support/dev.42ch.mstar-factory/foreman/dsh-home" dsh web`,
  );
  expect(command).not.toBe("dsh web");
  expect(command).toContain("&&");
  expect(command).toContain(`DSH_HOME="$HOME/Library/Application Support/dev.42ch.mstar-factory/foreman/dsh-home"`);
  expect(command).not.toContain(HOME);
  expect(command).not.toContain("~/.dsh");
});

test("a data directory outside the standard suffix yields no command", () => {
  expect(signInCommand(environment({ dataDir: "/tmp/other" }))).toBeNull();
  expect(signInCommand(environment({ dataDir: `${DATA_DIR}/nested` }))).toBeNull();
  expect(signInCommand(environment({ dataDir: null }))).toBeNull();
  expect(signInCommand(environment({ home: null }))).toBeNull();
  expect(signInCommand(environment({ platform: "linux" }))).toBeNull();
});

test("the guide shows the exact command it would copy, and recovery copy when it cannot", () => {
  const guide = buildSignInGuide(environment());
  expect(guide.title).toBe(SIGN_IN_HEADING);
  const commands = guide.steps.flatMap((step) => (step.command === undefined ? [] : [step.command]));
  expect(commands).toEqual([signInCommand(environment())!]);
  expect(JSON.stringify(guide)).toContain("账号菜单");
  expect(JSON.stringify(guide)).not.toContain(HOME);
  expect(JSON.stringify(guide)).not.toContain("~/.dsh");

  const recovery = buildSignInGuide(environment({ dataDir: "/tmp/other" }));
  expect(recovery.title).toBe(SIGN_IN_HEADING);
  expect(recovery.steps.some((step) => step.command !== undefined)).toBe(false);
  expect(JSON.stringify(recovery)).toContain("重新打开应用");
  expect(JSON.stringify(recovery)).not.toContain("/tmp/other");
  expect(JSON.stringify(recovery)).not.toContain(HOME);
});

test("the live environment has no usable command when the host reports no data directory", () => {
  const environment = currentSignInEnvironment();
  expect(typeof environment.platform).toBe("string");
  if (process.dataDir === null) {
    expect(signInCommand(environment)).toBeNull();
  }
});
