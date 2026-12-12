/**
 * The shipped query-only Factory plugin's external shape. `index.js` is plain ESM that the DSH
 * loader imports at run time, so this declaration is the only place the Hub's compiler learns what
 * the module exports; the composition it runs under stays in the manifest and the patch.
 */
export declare const name: string;
export declare const inject: readonly string[];
export declare const PROFILE: "factory-brain";
export declare const MARKER: "__MSTAR_BRAIN__";
/** Test seam: the report stream, replaceable without a child process. */
export declare const internals: {
  stdout: { write(text: string, done: () => void): unknown };
};
/** Makes this process's one account query and exits; a second call is a no-op. */
export declare function apply(ctx: unknown): void;
