import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import {
  exemptLongUploadsFromRequestTimeout,
  isAttachmentUploadRequest,
} from "./longUploadTimeout";

const routeCases: ReadonlyArray<
  readonly [method: string | undefined, url: string | undefined, boolean]
> = [
  ["PUT", "/api/attachments/upload/token-123", true],
  ["PUT", "/api/attachments/upload/token-123?foo=bar", true],
  ["PUT", "/chat/api/attachments/upload/token-123", true],
  ["PUT", "/chat/api/attachments/upload/token-123?foo=bar", true],
  ["PUT", "/api/attachments/upload/", false],
  ["PUT", "/chat/api/attachments/upload/", false],
  ["POST", "/api/attachments/upload/token-123", false],
  ["GET", "/api/attachments/upload/token-123", false],
  ["PUT", "/api/other", false],
  [undefined, "/api/attachments/upload/token-123", false],
  ["PUT", undefined, false],
];

for (const [method, url, expected] of routeCases) {
  NodeAssert.equal(
    isAttachmentUploadRequest(method, url),
    expected,
    `isAttachmentUploadRequest(${String(method)}, ${String(url)})`,
  );
}

const server = exemptLongUploadsFromRequestTimeout(
  NodeHttp.createServer({ requestTimeout: 60, connectionsCheckingInterval: 10 }, (req, res) => {
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
    });
    req.on("end", () => {
      res.writeHead(204, { "x-received-bytes": String(bytes) }).end();
    });
  }),
  160,
);

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
const address = server.address();
if (!address || typeof address === "string") throw new Error("expected TCP server address");
const { port } = address;

try {
  // 1. Slow but progressing uploads on both /api and /chat survive past requestTimeout (60ms)
  // and even past stallTimeoutMs (160ms) because chunks reset the inactivity timer.
  for (const path of ["/api/attachments/upload/tok-a", "/chat/api/attachments/upload/tok-b"]) {
    const chunks = ["aa", "bb", "cc", "dd", "ee"];
    const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const result = await new Promise<{ status: number | undefined; received: string | undefined }>(
      (resolve, reject) => {
        const req = NodeHttp.request(
          {
            host: "127.0.0.1",
            port,
            method: "PUT",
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
            (index + 1) * 45,
          );
        });
      },
    );
    NodeAssert.equal(result.status, 204, `expected 204 for ${path}`);
    NodeAssert.equal(result.received, String(totalLength), `expected full body for ${path}`);
  }

  // 2. Non-upload requests still hit Node's requestTimeout.
  const nonUploadClosed = await new Promise<boolean>((resolve) => {
    const req = NodeHttp.request({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: "/api/other",
      agent: false,
      headers: { "content-length": 4 },
    });
    req.on("error", () => {});
    req.once("close", () => resolve(true));
    req.flushHeaders();
  });
  NodeAssert.equal(nonUploadClosed, true);

  // 3. A stalled upload closes once stallTimeoutMs expires.
  const stalledClosed = await new Promise<boolean>((resolve) => {
    const req = NodeHttp.request({
      host: "127.0.0.1",
      port,
      method: "PUT",
      path: "/api/attachments/upload/stalled",
      agent: false,
      headers: { "content-length": 4 },
    });
    req.on("error", () => {});
    req.once("close", () => resolve(true));
    req.flushHeaders();
  });
  NodeAssert.equal(stalledClosed, true);

  // 4. A keep-alive socket reused after an upload finishes enforces requestTimeout again.
  const agent = new NodeHttp.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const firstStatus = await new Promise<number | undefined>((resolve, reject) => {
      const req = NodeHttp.request(
        {
          host: "127.0.0.1",
          port,
          method: "PUT",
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

    const secondClosed = await new Promise<boolean>((resolve) => {
      const req = NodeHttp.request({
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/api/other",
        agent,
        headers: { "content-length": 4 },
      });
      req.on("error", () => {});
      req.once("close", () => resolve(true));
      req.flushHeaders();
    });
    NodeAssert.equal(secondClosed, true);
  } finally {
    agent.destroy();
  }
} finally {
  server.close();
}

console.log(`longUploadTimeout: ${routeCases.length + 5} checks pass`);
