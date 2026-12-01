import type { Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { authorize } from "./auth.js";
import type { Bus, BusEvent } from "./bus.js";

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
}

export interface WebSocketHandle {
  /**
   * Sends every client a close frame with `code` and settles once each is gone. `force` terminates
   * them instead of waiting for the peer's answer.
   */
  closeAll(code: number, force?: boolean): Promise<void>;
}

/** A peer buffered past this has stopped reading; it is closed rather than queued for. */
const MAX_BUFFERED_BYTES = 1024 * 1024;

/**
 * No body: the status line is the whole refusal, and a `ws` client reports it as an unexpected
 * response instead of a frame. Nothing from the request — the presented headers included — is echoed.
 */
function refuse(socket: Duplex, status: number, reason: string): void {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/** A path segment is percent-encoded by clients; one that is not readable names no factory. */
function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function matches(client: Client, event: BusEvent): boolean {
  if (client.factoryId === undefined) return true;
  return event.type === "factory.created"
    ? event.factory.id === client.factoryId
    : event.cell.factoryId === client.factoryId;
}

/**
 * Terminates `/ws/hub/summary` and `/ws/factories/:factoryId/stage` on the server's `upgrade`
 * event and fans out every `BusEvent` as `{ seq, event }`. One subscription, registered here before
 * the listener accepts anyone, serves every client, so no emit can fall between accept and subscribe.
 */
export function attachWebSocket(server: HttpServer, input: WebSocketInput): WebSocketHandle {
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<Client>();
  /** Process-wide, both endpoints: every event takes the next number, delivered or not. */
  let seq = 0;

  input.bus.onAny((event) => {
    seq += 1;
    const frame = JSON.stringify({ seq, event });
    for (const client of clients) {
      if (client.socket.readyState !== WebSocket.OPEN) continue;
      if (client.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
        client.socket.close(1008);
        continue;
      }
      if (matches(client, event)) client.socket.send(frame);
    }
  });

  server.on("upgrade", (request, socket, head) => {
    const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
    const segments = pathname.split("/").filter((segment) => segment !== "");
    const stage = segments.length === 4 && segments[0] === "ws" && segments[1] === "factories" && segments[3] === "stage";
    const summary = segments.length === 3 && segments[0] === "ws" && segments[1] === "hub" && segments[2] === "summary";

    // Same order as the HTTP gate: shutdown, then the route, then Origin, then the bearer.
    if (input.isClosing()) return refuse(socket, 503, "Service Unavailable");
    if (!stage && !summary) return refuse(socket, 404, "Not Found");

    const verdict = authorize(
      { origin: request.headers.origin, authorization: request.headers.authorization },
      input.token,
    );
    if (verdict !== "ok") {
      return refuse(socket, verdict.status, verdict.status === 403 ? "Forbidden" : "Unauthorized");
    }

    const raw = segments[2];
    const factoryId = stage && raw !== undefined ? decodeSegment(raw) : undefined;
    if (stage && (factoryId === undefined || !input.factoryExists(factoryId))) {
      return refuse(socket, 404, "Not Found");
    }

    wss.handleUpgrade(request, socket, head, (accepted) => {
      const client: Client = { socket: accepted, factoryId };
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
        gone.push(
          new Promise<void>((settle) => {
            if (client.socket.readyState === WebSocket.CLOSED) {
              settle();
              return;
            }
            client.socket.once("close", () => settle());
            if (force) client.socket.terminate();
            else client.socket.close(code);
          }),
        );
      }
      return Promise.all(gone).then(() => undefined);
    },
  };
}
