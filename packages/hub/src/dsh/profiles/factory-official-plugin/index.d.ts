/** The shipped DSH plug-in is JavaScript; this declares only the surface its tests import. */
export const name: string;
export const inject: readonly string[];
export const PROFILE: string;
export const MARKER: string;
export const internals: { readonly stdout: { write(text: string, done: () => void): void } };
export function apply(ctx: unknown): void;
