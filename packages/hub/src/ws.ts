import type { Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { authorize } from "./auth.ts";
import type { Bus, BusEvent } from "./bus.ts";

/** One accepted subscriber: `factoryId` absent means `/ws/hub/summary`, present means that stage. */
interface Client {
  readonly socket: WebSocket;
  readonly factoryId: string | undefined;
}

export interface WebSocketInput {
  readonly bus: Bus;
  readonly token: string;
  /** Read per upgrade, so a stop in progress refuses the peer instead of accepting it. */
  readonly isClosing: () => boolean;
  readonly factoryExists: (factoryId: string) => boolean;
  /** Test seams: the fan-out bound (default 1 MiB) and the close grace below. */
  readonly maxBufferedBytes?: number;
  readonly closeGraceMs?: number;
}

export interface WebSocketHandle {
  /**
   * Sends every client a close frame with `code` and settles once each is gone. `force` terminates
   * them instead of waiting for the peer's answer.
   */
  closeAll(code: number, force?: boolean): Promise<void>;
  /** Ends fan-out: the bus subscription is gone, so later emits reach no handler here. */
  dispose(): void;
}

export type UpgradeTarget =
  | { readonly ok: true; readonly kind: "summary" }
  | { readonly ok: true; readonly kind: "stage"; readonly factoryId: string }
  | { readonly ok: false; readonly status: 400 | 404 };

const SUMMARY_PATH = "/ws/hub/summary";
/** One non-empty id segment; repeated or trailing slashes, a query, or a fragment never match. */
const STAGE_PATH = /^\/ws\/factories\/([^/?#]+)\/stage$/;

function canDecode(value: string): boolean {
  try {
    decodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Exact endpoint matching on the raw target, since `new URL` would normalise away the slashes the
 * contract distinguishes. The URL parser is consulted only for parseability (`//`, `http://[` are
 * malformed); its normalised path is never routed. Invalid percent-encoding in the id is malformed
 * too, and the id is decoded exactly once.
 */
export function parseUpgradeTarget(raw: string | undefined): UpgradeTarget {
  if (raw === undefined || !URL.canParse(raw, "http://127.0.0.1") || !canDecode(raw)) {
    return { ok: false, status: 400 };
  }
  if (raw === SUMMARY_PATH) return { ok: true, kind: "summary" };
  const encoded = STAGE_PATH.exec(raw)?.[1];
  if (encoded === undefined) return { ok: false, status: 404 };
  return { ok: true, kind: "stage", factoryId: decodeURIComponent(encoded) };
}

/** A peer buffered past this has stopped reading; it is closed rather than queued for. */
const MAX_BUFFERED_BYTES = 1024 * 1024;

/** How long a peer may take to answer a close frame before the socket is terminated. */
export const WS_CLOSE_GRACE_MS = 5_000;

/** Status line text: the refusal has no body, so this is all the peer reads. */
const REASON: Readonly<Record<400 | 401 | 403 | 404 | 503, string>> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  503: "Service Unavailable",
};

/**
 * No body: the status line is the whole refusal, and a `ws` client reports it as an unexpected
 * response instead of a frame. Nothing from the request — the presented headers included — is echoed.
 */
function refuse(socket: Duplex, status: keyof typeof REASON): void {
  socket.write(`HTTP/1.1 ${status} ${REASON[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function matches(client: Client, event: BusEvent): boolean {
  if (client.factoryId === undefined) return true;
  if (event.type === "factory.created") return event.factory.id === client.factoryId;
  if (event.type === "cell.created") return event.cell.factoryId === client.factoryId;
  // A sign-in attempt belongs to no factory: only `/ws/hub/summary` clients receive it.
  return false;
}

/** Terminates a peer at once and settles when its socket is gone. */
function terminateNow(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise<void>((settle) => {
    socket.once("close", () => settle());
    socket.terminate();
  });
}

/**
 * Closes one peer and terminates it when no close event arrives within `graceMs`: a peer that
 * does not answer the close frame cannot hold the server open.
 */
function retire(socket: WebSocket, code: number, graceMs: number): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise<void>((settle) => {
    const timer = setTimeout(() => socket.terminate(), graceMs);
    socket.once("close", () => {
      clearTimeout(timer);
      settle();
    });
    socket.close(code);
  });
}

/**
 * Terminates `/ws/hub/summary` and `/ws/factories/:factoryId/stage` on the server's `upgrade`
 * event and fans out every `BusEvent` as `{ seq, event }`. The single subscription is created with
 * the handle, so only a started server subscribes; a socket joins its endpoint's client set before
 * it is accepted, so no emit is lost between accept and delivery.
 */
export function attachWebSocket(server: HttpServer, input: WebSocketInput): WebSocketHandle {
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<Client>();
  /** Sockets already told to close: the frame that crossed the bound is their last. */
  const retiring = new WeakSet<WebSocket>();
  const maxBufferedBytes = input.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
  const closeGraceMs = input.closeGraceMs ?? WS_CLOSE_GRACE_MS;
  /** Process-wide, both endpoints: every event takes the next number, delivered or not. */
  let seq = 0;
  let disposed = false;

  const unsubscribe = input.bus.onAny((event) => {
    seq += 1;
    const frame = JSON.stringify({ seq, event });
    for (const client of clients) {
      // A peer already closing receives no further frame.
      if (retiring.has(client.socket) || client.socket.readyState !== WebSocket.OPEN) continue;
      if (!matches(client, event)) continue;
      client.socket.send(frame);
      // Checked after the write: the write that crosses the bound is the peer's last frame.
      if (client.socket.bufferedAmount > maxBufferedBytes) {
        retiring.add(client.socket);
        void retire(client.socket, 1008, closeGraceMs);
      }
    }
  });

  server.on("upgrade", (request, socket, head) => {
    // Same order as the HTTP gate: shutdown, then the target, then Origin, then the bearer.
    if (input.isClosing()) return refuse(socket, 503);
    const target = parseUpgradeTarget(request.url);
    if (!target.ok) return refuse(socket, target.status);

    const verdict = authorize(
      { origin: request.headers.origin, authorization: request.headers.authorization },
      input.token,
    );
    if (verdict !== "ok") return refuse(socket, verdict.status);

    if (target.kind === "stage" && !input.factoryExists(target.factoryId)) {
      return refuse(socket, 404);
    }

    wss.handleUpgrade(request, socket, head, (accepted) => {
      const client: Client = {
        socket: accepted,
        factoryId: target.kind === "stage" ? target.factoryId : undefined,
      };
      clients.add(client);
      // An abrupt peer must reach a listener, not an unhandled 'error' in this process.
      accepted.on("error", () => accepted.terminate());
      accepted.once("close", () => clients.delete(client));
    });
  });

  return {
    closeAll(code, force = false) {
      const gone: Promise<void>[] = [];
      for (const client of clients) {
        retiring.add(client.socket);
        gone.push(force ? terminateNow(client.socket) : retire(client.socket, code, closeGraceMs));
      }
      return Promise.all(gone).then(() => undefined);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      wss.close();
    },
  };
}
