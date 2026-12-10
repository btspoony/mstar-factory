import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { NODE_RUNTIME_PIN, type ArchiveFetch, type NodeRuntimeTarget } from "./node-runtime.ts";

/** The fixture build: a real generated archive for one committed target, used by focused tests. */
export const FIXTURE_TARGET: NodeRuntimeTarget = "darwin-arm64";
export const FIXTURE_ROOT = `node-v${NODE_RUNTIME_PIN.version}-${FIXTURE_TARGET}`;

export interface TarFixtureEntry {
  readonly name: string;
  readonly type?: "0" | "5" | "2" | "1" | "x";
  readonly mode?: number;
  /** A string, or the bytes of a real distribution file an e2e archive is built from. */
  readonly data?: string | Buffer;
  readonly link?: string;
}

/** One fixture archive served once per install; the call count proves idempotence avoids a download. */
export function archiveSource(bytes: Buffer): { readonly fetchArchive: ArchiveFetch; readonly calls: () => number } {
  let calls = 0;
  return {
    fetchArchive: async () => {
      calls += 1;
      return (async function* () {
        yield bytes;
      })();
    },
    calls: () => calls,
  };
}

export function digestOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, "0")}\0`;
}

function tarHeader(entry: TarFixtureEntry, size: number): Buffer {
  const header = Buffer.alloc(512);
  let name = entry.name;
  let prefix = "";
  if (name.length > 100) {
    const cut = name.lastIndexOf("/", 154);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
  }
  header.write(name, 0, 100, "utf8");
  header.write(octal(entry.mode ?? 0o644, 8), 100, "ascii");
  header.write(octal(0, 8), 108, "ascii");
  header.write(octal(0, 8), 116, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.write("        ", 148, "ascii");
  header.write(entry.type ?? "0", 156, "ascii");
  header.write(entry.link ?? "", 157, 100, "utf8");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  header.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return header;
}

/** One gzip-compressed ustar archive in the shape a Node release archive has. */
export function tarGzip(entries: readonly TarFixtureEntry[], level?: number): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? "");
    const size = entry.type === "5" || entry.type === "2" ? 0 : data.length;
    blocks.push(tarHeader(entry, size));
    if (size > 0) {
      blocks.push(data);
      blocks.push(Buffer.alloc((512 - (size % 512)) % 512));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), level === undefined ? {} : { level });
}

/** A shell script standing in for the interpreter: it reports the pinned version and may leave a mark. */
export function interpreterScript(version: string = NODE_RUNTIME_PIN.version, marker?: string): string {
  const touch = marker === undefined ? "" : `/usr/bin/touch '${marker}'\n`;
  return `#!/bin/sh\n${touch}printf 'v${version}\\n'\n`;
}

/**
 * The entries of one fixture archive, under `root` — the archive's single top-level directory. The
 * default is the committed fixture target the focused tests use; an e2e archive passes the root the
 * build it stands in for really has, `node-v<version>-<target>` for the host it runs on.
 */
export function nodeFixtureEntries(script: string, root: string = FIXTURE_ROOT): readonly TarFixtureEntry[] {
  return [
    { name: `${root}/`, type: "5", mode: 0o755 },
    { name: `${root}/bin/`, type: "5", mode: 0o755 },
    { name: `${root}/bin/node`, mode: 0o755, data: script },
    { name: `${root}/LICENSE`, mode: 0o644, data: "fixture license\n" },
    {
      name: `${root}/lib/node_modules/npm/bin/npm-cli.js`,
      mode: 0o644,
      data: "// fixture npm\n",
    },
    {
      name: `${root}/lib/node_modules/example/lib/deeply/nested/path/that/exceeds/one/hundred/characters/module.js`,
      mode: 0o644,
      data: "export {};\n",
    },
  ];
}
