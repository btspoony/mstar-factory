// The official Factory DSH plugin for account verification. It is the only DSH-specific piece
// onboarding loads: in a fresh query-only process it makes exactly one `deepseekAccount.getProfile`
// call, prints one allowlisted line and exits. It imports no credential store, starts no webserver
// and runs no model or turn.
import { readFileSync } from "node:fs";

const { name: PLUGIN, version: VERSION } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

export const name = PLUGIN;
export const inject = ["deepseekAccount"];

export const PROFILE = "factory-brain";
export const MARKER = "__MSTAR_BRAIN__";

// Test seam: the report stream, replaceable without a child process.
export const internals = { stdout: process.stdout };

const CLIENT = { version: VERSION, locale: "en_US", timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 };

/** One query and one report for this process; a second apply would make the answer ambiguous. */
let started = false;
let answered = false;

export function apply(ctx) {
  if (started) return;
  started = true;
  const attempt = process.env["MSTAR_BRAIN_ATTEMPT"];
  const runtimeId = process.env["MSTAR_BRAIN_RUNTIME"];
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(attempt ?? "") || !/^[0-9a-f]{32}$/.test(runtimeId ?? "")) {
    finish(ctx, { status: "unverified", code: "ACCOUNT_ROUTE_MALFORMED" }, 0);
    return;
  }
  // The one account query of this process: no getState, no watch, no prefetch, no retry.
  Promise.resolve(ctx.deepseekAccount.getProfile(CLIENT)).then(
    (profile) => {
      if (profile === null) finish(ctx, { status: "unauthenticated", code: null });
      else if (profile.status === "ready") finish(ctx, { status: "verified", code: null });
      else finish(ctx, { status: "unverified", code: "ACCOUNT_QUERY_FAILED" });
    },
    () => finish(ctx, { status: "unverified", code: "ACCOUNT_QUERY_FAILED" }),
  );
}

function finish(ctx, outcome, getProfileCalls = 1) {
  if (answered) return;
  answered = true;
  const report = {
    attempt: process.env["MSTAR_BRAIN_ATTEMPT"],
    runtimeId: process.env["MSTAR_BRAIN_RUNTIME"],
    profile: PROFILE,
    plugin: PLUGIN,
    pluginVersion: VERSION,
    processes: 1,
    getProfileCalls,
    prefetched: false,
    status: outcome.status,
    code: outcome.code,
  };
  const exit = () => {
    const appExit = ctx.get?.("appExit");
    if (appExit !== undefined) appExit(outcome.status === "unverified" ? 1 : 0);
    else process.exit(outcome.status === "unverified" ? 1 : 0);
  };
  internals.stdout.write(`${MARKER} ${JSON.stringify(report)}\n`, exit);
}
