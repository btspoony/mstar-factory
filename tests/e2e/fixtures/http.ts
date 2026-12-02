import { request as httpRequest, type IncomingMessage } from "node:http";

export interface Response {
  readonly status: number;
  readonly body: unknown;
}

function collect(res: IncomingMessage): Promise<Response> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    // A reset mid-body rejects here with ECONNRESET: the forced-stop scenario asserts that.
    res.on("error", reject);
    res.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve({ status: res.statusCode ?? 0, body: text === "" ? undefined : JSON.parse(text) });
      } catch (cause) {
        reject(new Error(`response body is not JSON: ${text}`, { cause }));
      }
    });
  });
}

/**
 * One request over `node:http`, so a refused connection reaches the test as its own error code
 * (`ECONNREFUSED` after a shutdown) instead of a wrapped `TypeError`.
 *
 * `body` is JSON-encoded unless it is a string, which is how a test sends a body that is not JSON.
 */
function send(
  base: string,
  method: string,
  path: string,
  body: string | object | undefined,
  authorization?: string,
): Promise<Response> {
  const payload = typeof body === "string" ? body : body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(new URL(path, base), {
      method,
      headers: {
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
        ...(authorization === undefined ? {} : { authorization }),
      },
    });
    req.on("error", reject);
    req.on("response", (res) => {
      void collect(res).then(resolve, reject);
    });
    req.end(payload);
  });
}

/** A read route: open by design, so it carries no bearer. */
export function request(
  base: string,
  method: string,
  path: string,
  body?: string | object,
): Promise<Response> {
  return send(base, method, path, body);
}

/**
 * A mutating route: the same client plus the bearer the Hub requires. `token` is the Hub's own
 * value, read from its state directory by the caller — never a literal.
 */
export function authedRequest(
  base: string,
  method: string,
  path: string,
  token: string,
  body?: string | object,
): Promise<Response> {
  return send(base, method, path, body, `Bearer ${token}`);
}

export interface SlowPost {
  /**
   * Resolves once the server has parsed the headers and dispatched the request; await it before
   * signaling the Hub so the drain sees this request rather than racing the signal.
   */
  readonly received: Promise<void>;
  /** The server's answer; rejects with the socket error when the connection dies. */
  readonly response: Promise<Response>;
  /** Sends the rest of the body; nothing can answer until this runs. */
  end(rest: string): void;
}

/**
 * Headers plus half a body, left in flight: chunked encoding means the Hub sees no end until
 * `end()` writes the rest — the request the shutdown group drains.
 *
 * `Expect: 100-continue` is the receipt signal: the Hub answers `100 Continue` only after it has
 * parsed the headers and dispatched the request, so `received` resolves after that dispatch.
 */
export function slowPost(base: string, path: string, token: string, chunk: string): SlowPost {
  const req = httpRequest(new URL(path, base), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      expect: "100-continue",
      authorization: `Bearer ${token}`,
    },
  });
  // `Promise.withResolvers` is es2024; the workspace targets es2023.
  const received = new Promise<void>((resolve, reject) => {
    req.on("continue", () => resolve());
    req.on("error", reject);
  });
  const response = new Promise<Response>((resolve, reject) => {
    req.on("error", reject);
    req.on("response", (res) => {
      void collect(res).then(resolve, reject);
    });
  });
  // The forced-stop test never awaits the body it resets; that must not surface as unhandled.
  void received.catch(() => undefined);
  void response.catch(() => undefined);
  req.write(chunk);
  return { received, response, end: (rest) => req.end(rest) };
}
