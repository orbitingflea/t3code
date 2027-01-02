import type * as NodeHttp from "node:http";

const UPLOAD_STALL_TIMEOUT_MS = 5 * 60_000;
const UPLOAD_PATH_PREFIXES = ["/api/attachments/upload/", "/chat/api/attachments/upload/"] as const;

interface SocketUploadState {
  activeUploads: number;
  pendingResponses: number;
}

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
  const socketStates = new WeakMap<object, SocketUploadState>();
  const emit = server.emit.bind(server);
  server.emit = (event: string, ...args: unknown[]) => {
    const [error, socket] = args;
    return event === "clientError" &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ERR_HTTP_REQUEST_TIMEOUT" &&
      typeof socket === "object" &&
      socket !== null &&
      (socketStates.get(socket)?.activeUploads ?? 0) > 0
      ? true
      : emit(event, ...args);
  };
  server.prependListener(
    "request",
    (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
      const { socket } = request;
      if (response.writableFinished || response.destroyed) return;
      let state = socketStates.get(socket);
      if (!state) {
        state = { activeUploads: 0, pendingResponses: 0 };
        socketStates.set(socket, state);
      }
      state.pendingResponses += 1;

      const isUpload = isAttachmentUploadRequest(request.method, request.url);
      if (isUpload) {
        state.activeUploads += 1;
        request.setTimeout(stallTimeoutMs);
      }

      let responseDone = false;
      const finishResponse = () => {
        if (responseDone) return;
        responseDone = true;
        response.off("finish", finishResponse);
        response.off("close", finishResponse);
        state.pendingResponses -= 1;
        if (state.activeUploads === 0 && state.pendingResponses === 0) {
          socketStates.delete(socket);
        }
      };
      response.once("finish", finishResponse);
      response.once("close", finishResponse);

      if (!isUpload) return;

      let uploadCleared = false;
      const clearUpload = () => {
        if (uploadCleared) return;
        uploadCleared = true;
        request.off("close", clearUpload);
        response.off("close", clearUpload);
        state.activeUploads -= 1;
        if (state.activeUploads > 0) return;
        if (state.pendingResponses > 0) {
          if (!socket.destroyed) socket.setTimeout(server.timeout);
        } else {
          socketStates.delete(socket);
        }
      };
      request.once("close", clearUpload);
      response.once("close", clearUpload);
    },
  );
  return server;
}
