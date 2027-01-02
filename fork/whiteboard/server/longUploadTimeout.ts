import type * as NodeHttp from "node:http";

const UPLOAD_STALL_TIMEOUT_MS = 5 * 60_000;
const UPLOAD_PATH_PREFIXES = ["/api/attachments/upload/", "/chat/api/attachments/upload/"] as const;

export function isAttachmentUploadRequest(
  method: string | undefined,
  url: string | undefined,
): boolean {
  if (method !== "POST" || !url) return false;
  const pathname = url.split("?", 1)[0] ?? "";
  return UPLOAD_PATH_PREFIXES.some(
    (prefix) => pathname.startsWith(prefix) && pathname.length > prefix.length,
  );
}

/**
 * Exempts attachment upload requests from Node's overall `requestTimeout` while keeping a
 * per-socket inactivity timeout so stalled uploads still close and other requests keep the limit.
 */
export function exemptLongUploadsFromRequestTimeout(
  server: NodeHttp.Server,
  stallTimeoutMs = UPLOAD_STALL_TIMEOUT_MS,
): NodeHttp.Server {
  const longUploadSockets = new WeakSet<object>();
  const emit = server.emit.bind(server);
  server.emit = (event: string, ...args: unknown[]) => {
    const [error, socket] = args;
    return event === "clientError" &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ERR_HTTP_REQUEST_TIMEOUT" &&
      typeof socket === "object" &&
      socket !== null &&
      longUploadSockets.has(socket)
      ? true
      : emit(event, ...args);
  };
  server.on("request", (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    if (!isAttachmentUploadRequest(request.method, request.url)) return;
    const { socket } = request;
    longUploadSockets.add(socket);
    request.setTimeout(stallTimeoutMs);
    const clear = () => {
      if (longUploadSockets.delete(socket)) {
        socket.setTimeout(server.timeout);
      }
    };
    request.once("close", clear);
    response.once("close", clear);
  });
  return server;
}
