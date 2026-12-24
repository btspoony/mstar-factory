/**
 * Ambient types for the `node:*` specifiers reachable through the pure-domain
 * modules the single-process Hub imports. nsh check resolves the real
 * `@mstar-factory/node` sources for types, while the bundle aliases the
 * specifiers to NSH's builtins at runtime.
 */
declare module "node:crypto" {
  export function randomUUID(): string;
}

declare module "node:path" {
  export function join(...parts: string[]): string;
  export function isAbsolute(path: string): boolean;
  export function basename(path: string, ext?: string): string;
  export function dirname(path: string): string;
  export function resolve(...parts: string[]): string;
}

declare module "node:fs" {
  export interface Stats {
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    isFile(): boolean;
  }
  export const constants: {
    readonly O_CREAT: number;
    readonly O_EXCL: number;
    readonly O_NOFOLLOW: number;
    readonly O_RDWR: number;
  };
  export function realpathSync(path: string): string;
  export function statSync(path: string): Stats;
  export function existsSync(path: string): boolean;
  export function lstatSync(path: string): Stats;
  export function mkdirSync(path: string, options?: { readonly recursive?: boolean; readonly mode?: number }): string | undefined;
  export function closeSync(fd: number): void;
  export function openSync(path: string, flags: number, mode?: number): number;
}

declare module "node:fs/promises" {
  export function mkdir(path: string, options?: { readonly recursive?: boolean }): Promise<string | undefined>;
}

declare namespace NodeJS {
  interface ErrnoException extends Error {
    readonly code?: string;
    readonly errno?: number;
    readonly syscall?: string;
    readonly path?: string;
  }
  interface ProcessEnv {
    readonly [key: string]: string | undefined;
  }
}
