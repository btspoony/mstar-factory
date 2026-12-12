/**
 * The store's whole SQL surface: schema DDL, migrations and transactions stay in the
 * TypeScript modules that own them, so the engine behind `StoreOpener` can change without
 * any consumer's SQL changing.
 *
 * Nothing here imports an engine: a host binds its own adapter to `StoreOpener` and passes it
 * into the store-opening functions, so the choice of engine is a module-graph decision.
 */
export type StoreParameter = null | number | string;

export interface StoreStatement {
  /** The first row, or `undefined` when the statement matches none: consumers test that. */
  get(...params: StoreParameter[]): Record<string, unknown> | undefined;
  all(...params: StoreParameter[]): Record<string, unknown>[];
  run(...params: StoreParameter[]): { changes: number };
  /**
   * Row cursor, so a scan can stop without materializing every row it would have read.
   *
   * shortcut: kept only while `listArchiveTail` reads a cursor; task 3 replaces that scan with
   * bounded SQL selection and removes this member, since the NSH engine keeps no cursor.
   */
  iterate(...params: StoreParameter[]): Iterator<Record<string, unknown>>;
}

export interface StoreConnection {
  exec(sql: string): void;
  prepare(sql: string): StoreStatement;
  /** True while a `BEGIN` is open on this connection. */
  readonly isTransaction: boolean;
  /** Closing an already closed connection changes nothing. */
  close(): void;
}

/** Opens one connection with the calling host's engine. Shared modules only ever receive one. */
export type StoreOpener = (
  path: string,
  options?: { readonly readOnly?: boolean; readonly timeoutMs?: number },
) => StoreConnection;
