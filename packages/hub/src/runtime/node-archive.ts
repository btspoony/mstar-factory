/**
 * The owned-Node download and extraction streams of the one Node build the Hub runs, split out of
 * `node-runtime.ts` (N1, `specs/native-foundations.md` §7.4). The application keeps the
 * installed-runtime path and never loads this module: its callers are the two Node entry points
 * `runtime/bootstrap-install.ts` and `runtime/install-cli.ts`, which P44 deletes, after which the
 * module waits in the deferred set for I-000301 (in-app onboarding).
 *
 * Both seams are needed before the first production edit that reaches a download: the HTTP source
 * and the gunzip stream over the already-open archive descriptor, so extraction consumes the same
 * bytes the digest was computed from and a pathname swap cannot change them.
 */
import { createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";
import type { ArchiveFetch } from "../node-runtime.ts";

/** The production archive source: the official URL, cancelled by the installer's deadline. */
export const defaultFetch: ArchiveFetch = async (url, signal) => {
  const response = await fetch(url, signal === undefined ? {} : { signal });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  if (response.body === null) throw new Error(`${url} answered without a body`);
  return response.body as unknown as AsyncIterable<Uint8Array>;
};

/**
 * One gunzip stream over the range of the open archive descriptor the download already wrote, so
 * extraction cannot be redirected to another file between the digest and the read.
 */
export function openArchiveStream(
  archivePath: string,
  fd: number,
  size: number,
): AsyncIterable<Uint8Array> {
  return createReadStream(archivePath, {
    fd,
    start: 0,
    end: Math.max(0, size - 1),
    autoClose: false,
  }).pipe(createGunzip()) as unknown as AsyncIterable<Uint8Array>;
}
