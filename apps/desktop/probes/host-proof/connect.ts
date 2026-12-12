/**
 * The one rule the network-connect probe needs. nsh's `connect` returns a
 * promise that settles once the connection is up, or rejects with the OS's own
 * error, so there is no `'connect'` event to wait for. What it does not give an
 * app is a deadline: a probe that waits for a silent peer would never write its
 * receipt. The socket is closed whichever way that wait ends.
 */

/** What this probe needs from a connected socket. */
export interface ProbeSocket {
  close(): void;
}

/** `net.connect`'s shape, narrowed to what this probe asks of it. */
export type ConnectSocket = (options: { host: string; port: number }) => Promise<ProbeSocket>;

const DEFAULT_BOUND_MS = 3_000;

/** Resolves once the host let this process connect; rejects on that error or after `boundMs`. */
export async function connectOnce(
  connect: ConnectSocket,
  options: { host: string; port: number },
  boundMs = DEFAULT_BOUND_MS,
): Promise<void> {
  const pending = connect(options);
  // Closed on arrival, including a socket only delivered after the bound.
  void pending.then(
    (socket) => socket.close(),
    () => {},
  );
  let cancelTimer = () => {};
  const expired = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error(`no connect within ${boundMs} ms`)), boundMs);
    cancelTimer = () => clearTimeout(timer);
  });
  try {
    await Promise.race([pending, expired]);
  } finally {
    cancelTimer();
  }
}
