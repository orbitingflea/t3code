import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import {
  exemptLongUploadsFromRequestTimeout,
  isAttachmentUploadRequest,
} from "./longUploadTimeout";

const routeCases: ReadonlyArray<
  readonly [method: string | undefined, url: string | undefined, boolean]
> = [
  ["POST", "/api/attachments/upload/token-123", true],
  ["POST", "/api/attachments/upload/token-123?foo=bar", true],
  ["POST", "/chat/api/attachments/upload/token-123", true],
  ["POST", "/chat/api/attachments/upload/token-123?foo=bar", true],
  ["POST", "/api/attachments/upload/", false],
  ["POST", "/chat/api/attachments/upload/", false],
  ["PUT", "/api/attachments/upload/token-123", false],
  ["GET", "/api/attachments/upload/token-123", false],
  ["POST", "/api/other", false],
  [undefined, "/api/attachments/upload/token-123", false],
  ["POST", undefined, false],
];

for (const [method, url, expected] of routeCases) {
  NodeAssert.equal(
    isAttachmentUploadRequest(method, url),
    expected,
    `isAttachmentUploadRequest(${String(method)}, ${String(url)})`,
  );
}

const REQUEST_TIMEOUT_MS = 60;
const STALL_TIMEOUT_MS = 240;

const clientErrorCodes: string[] = [];
const server = exemptLongUploadsFromRequestTimeout(
  NodeHttp.createServer(
    { requestTimeout: REQUEST_TIMEOUT_MS, connectionsCheckingInterval: 10 },
    (req, res) => {
      let bytes = 0;
      req.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
      });
      req.on("end", () => {
        res.writeHead(204, { "x-received-bytes": String(bytes) }).end();
      });
    },
  ),
  STALL_TIMEOUT_MS,
);
server.on("clientError", (error: Error & { code?: string }, socket) => {
  clientErrorCodes.push(error.code ?? "UNKNOWN");
  socket.destroy();
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
const address = server.address();
if (!address || typeof address === "string") throw new Error("expected TCP server address");
const { port } = address;

function waitForClose(req: NodeHttp.ClientRequest, deadlineMs: number): Promise<number> {
  const startedAt = Date.now();
  return new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`request did not close within ${deadlineMs}ms`));
    }, deadlineMs);
    req.on("error", () => {});
    req.once("close", () => {
      clearTimeout(timer);
      resolve(Date.now() - startedAt);
    });
  });
}

try {
  // 1. Slow but progressing uploads on both /api and /chat survive past requestTimeout (60ms)
  // and past stallTimeoutMs (240ms) because chunks reset the inactivity timer.
  for (const path of ["/api/attachments/upload/tok-a", "/chat/api/attachments/upload/tok-b"]) {
    const chunks = ["aa", "bb", "cc", "dd", "ee", "ff"];
    const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const result = await new Promise<{ status: number | undefined; received: string | undefined }>(
      (resolve, reject) => {
        const req = NodeHttp.request(
          {
            host: "127.0.0.1",
            port,
            method: "POST",
            path,
            agent: false,
            headers: { "content-length": totalLength },
          },
          (res) => {
            res.resume();
            resolve({
              status: res.statusCode,
              received: res.headers["x-received-bytes"]?.toString(),
            });
          },
        );
        req.on("error", reject);
        req.flushHeaders();
        chunks.forEach((chunk, index) => {
          setTimeout(
            () => {
              if (index === chunks.length - 1) req.end(chunk);
              else req.write(chunk);
            },
            (index + 1) * 55,
          );
        });
      },
    );
    NodeAssert.equal(result.status, 204, `expected 204 for ${path}`);
    NodeAssert.equal(result.received, String(totalLength), `expected full body for ${path}`);
  }
  NodeAssert.deepEqual(clientErrorCodes, []);

  // 2. Non-upload requests still hit Node's requestTimeout (before stallTimeoutMs).
  const nonUploadReq = NodeHttp.request({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/api/other",
    agent: false,
    headers: { "content-length": 4 },
  });
  nonUploadReq.flushHeaders();
  const nonUploadElapsed = await waitForClose(nonUploadReq, STALL_TIMEOUT_MS - 40);
  NodeAssert.equal(nonUploadElapsed < STALL_TIMEOUT_MS, true);
  NodeAssert.deepEqual(clientErrorCodes, ["ERR_HTTP_REQUEST_TIMEOUT"]);

  // 3. A stalled upload survives requestTimeout and closes only when stallTimeoutMs expires.
  clientErrorCodes.length = 0;
  const stalledReq = NodeHttp.request({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/api/attachments/upload/stalled",
    agent: false,
    headers: { "content-length": 4 },
  });
  stalledReq.flushHeaders();
  const stalledElapsed = await waitForClose(stalledReq, STALL_TIMEOUT_MS + 400);
  NodeAssert.equal(
    stalledElapsed >= STALL_TIMEOUT_MS - 20,
    true,
    `expected stall close after ~${STALL_TIMEOUT_MS}ms, got ${stalledElapsed}ms`,
  );
  NodeAssert.deepEqual(clientErrorCodes, []);

  // 4. A keep-alive socket reused after an upload finishes enforces requestTimeout again.
  const agent = new NodeHttp.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const firstStatus = await new Promise<number | undefined>((resolve, reject) => {
      const req = NodeHttp.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/api/attachments/upload/keepalive-first",
          agent,
          headers: { "content-length": 2 },
        },
        (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode));
        },
      );
      req.on("error", reject);
      req.end("ok");
    });
    NodeAssert.equal(firstStatus, 204);

    clientErrorCodes.length = 0;
    const secondReq = NodeHttp.request({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: "/api/other",
      agent,
      headers: { "content-length": 4 },
    });
    secondReq.flushHeaders();
    const secondElapsed = await waitForClose(secondReq, STALL_TIMEOUT_MS - 40);
    NodeAssert.equal(secondElapsed < STALL_TIMEOUT_MS, true);
    NodeAssert.deepEqual(clientErrorCodes, ["ERR_HTTP_REQUEST_TIMEOUT"]);
  } finally {
    agent.destroy();
  }
} finally {
  server.close();
}

console.log(`longUploadTimeout: ${routeCases.length + 5} checks pass`);
