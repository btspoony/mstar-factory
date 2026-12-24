/**
 * `node:fs` alias for NSH: the headless runtime exposes no synchronous filesystem.
 * Only the module's imported names exist; none is on the mounted single-process Hub path,
 * so any accidental call refuses with a named error instead of touching host files.
 */
function unavailable(api: string): never {
  throw new Error(`NSH_FS_SYNC_UNAVAILABLE: node:fs.${api} is not available on this host`);
}

export function mkdirSync(_path: string, _options?: { readonly recursive?: boolean; readonly mode?: number }): never {
  return unavailable("mkdirSync");
}

export function realpathSync(_path: string): never {
  return unavailable("realpathSync");
}

export function statSync(_path: string): never {
  return unavailable("statSync");
}
