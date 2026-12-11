/**
 * The owned-Node boundary for the managed dsh home: the descriptor-bound preparation and ownership
 * proof run here, and the caller receives JSON-safe facts. The application process never imports
 * this module; P43 reaches it through `mstar-proc`, while today's Hub process is already the
 * application-owned Node. A facts-based `ManagedHome` verifies by canonical path, not by a
 * descriptor, so the caller cannot re-prove the inode after this call returns.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ManagedHomeError,
  openManagedHome,
  resolveManagedHome,
  type ManagedHome,
} from "../dsh/managed-home.ts";
import { verifyHomePath, type HomeIdentity } from "../dsh/snapshot.ts";

export interface ManagedHomeRequest {
  readonly stateDir: string;
  readonly dshHome: string;
}

export interface ManagedHomeFacts {
  readonly ok: true;
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
  readonly ownership: "absent" | "empty" | "marked";
  readonly cleanup?: readonly string[];
}

export interface ManagedHomeRefused {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
  readonly cleanup?: readonly string[];
}

export type ManagedHomePrepared = ManagedHomeFacts | ManagedHomeRefused;

/** One in-process preparation: resolve, open with the descriptor, prove it, then release it. */
export async function prepareManagedHome(request: ManagedHomeRequest): Promise<ManagedHomePrepared> {
  const resolved = resolveManagedHome(request.dshHome, request.stateDir);
  if (!resolved.ok) return { ok: false, code: resolved.code, message: resolved.message };
  let home: ManagedHome;
  try {
    home = await openManagedHome(resolved);
  } catch (cause) {
    return cause instanceof ManagedHomeError
      ? { ok: false, code: cause.code, message: cause.message, ...(cause.cleanup === undefined ? {} : { cleanup: cause.cleanup }) }
      : { ok: false, code: "DSH_HOME_UNWRITABLE", message: `DSH_HOME_UNWRITABLE: ${request.dshHome}: ${String(cause)}` };
  }
  const facts: ManagedHomeFacts = {
    ok: true,
    path: home.identity.path,
    dev: home.identity.dev,
    ino: home.identity.ino,
    ownership: resolved.ownership,
    ...(home.cleanup === undefined ? {} : { cleanup: home.cleanup }),
  };
  try {
    home.close();
  } catch (cause) {
    // The home opened; a release failure is residue the caller reports, never a refusal that hides it.
    return {
      ...facts,
      cleanup: [...(facts.cleanup ?? []), `${facts.path} (held descriptor): ${String(cause)}`],
    };
  }
  return facts;
}

/** A home whose identity was proven by `prepareManagedHome`; its descriptor is already released. */
export function managedHomeFromFacts(facts: ManagedHomeFacts): ManagedHome {
  const identity: HomeIdentity = { path: facts.path, dev: facts.dev, ino: facts.ino };
  return {
    identity,
    ...(facts.cleanup === undefined ? {} : { cleanup: facts.cleanup }),
    verify: () => verifyHomePath(identity),
    close: () => {
      // The preparation already released its descriptor; closing facts twice is still a no-op.
    },
  };
}

interface HelperAnswer {
  readonly result?: ManagedHomePrepared;
  readonly error?: string;
}

/** Runs the boundary in a child of this process, so the descriptor never crosses it. */
export async function runManagedHomeHelper(request: ManagedHomeRequest): Promise<ManagedHomePrepared> {
  const helper = fileURLToPath(new URL("./managed-home-node.ts", import.meta.url));
  return await new Promise<ManagedHomePrepared>((settle) => {
    // The helper is not an application child: it gets no loader/interpreter hooks from this process,
    // so an observer installed for dsh cannot run twice or alter the ownership proof.
    const env = { ...process.env };
    delete env["NODE_OPTIONS"];
    delete env["NODE_PATH"];
    delete env["LD_PRELOAD"];
    delete env["DYLD_INSERT_LIBRARIES"];
    const child = spawn(process.execPath, [helper], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (cause) => {
      settle({ ok: false, code: "DSH_HOME_UNWRITABLE", message: `DSH_HOME_UNWRITABLE: the managed-home helper did not start: ${String(cause)}` });
    });
    child.on("close", (code) => {
      if (stdout.length === 0) {
        settle({
          ok: false,
          code: "DSH_HOME_UNWRITABLE",
          message: `DSH_HOME_UNWRITABLE: the managed-home helper exited ${String(code)}: ${stderr.trim()}`,
        });
        return;
      }
      let answer: HelperAnswer;
      try {
        answer = JSON.parse(stdout) as HelperAnswer;
      } catch {
        settle({ ok: false, code: "DSH_HOME_UNWRITABLE", message: `DSH_HOME_UNWRITABLE: the managed-home helper answered invalid JSON` });
        return;
      }
      settle(answer.result ?? { ok: false, code: "DSH_HOME_UNWRITABLE", message: `DSH_HOME_UNWRITABLE: ${answer.error ?? "no result"}` });
    });
    child.stdin.end(JSON.stringify(request));
  });
}

/** The helper's own CLI: one JSON request on stdin, one JSON answer on stdout. */
async function main(): Promise<void> {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) raw += chunk;
  try {
    const request = JSON.parse(raw) as ManagedHomeRequest;
    const result = await prepareManagedHome(request);
    process.stdout.write(JSON.stringify({ result }));
  } catch (cause) {
    process.stdout.write(JSON.stringify({ error: cause instanceof Error ? cause.message : String(cause) }));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
