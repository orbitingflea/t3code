import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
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
const KEEP_ALIVE_TIMEOUT_MS = 50;
const KEEP_ALIVE_DEADLINE_MS = 2_000;
const KEEP_ALIVE_STALL_TIMEOUT_MS = 5_000;

const clientErrorCodes: string[] = [];
const serverSocketsByPath = new Map<string, NodeNet.Socket>();
const server = exemptLongUploadsFromRequestTimeout(
  NodeHttp.createServer(
    { requestTimeout: REQUEST_TIMEOUT_MS, connectionsCheckingInterval: 10 },
    (req, res) => {
      if (req.url) {
        serverSocketsByPath.set(req.url, req.socket);
      }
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
    let firstClientSocket: NodeNet.Socket | null = null;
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
      req.once("socket", (socket) => {
        firstClientSocket = socket;
      });
      req.on("error", reject);
      req.end("ok");
    });
    NodeAssert.equal(firstStatus, 204);
    NodeAssert.notEqual(firstClientSocket, null);

    clientErrorCodes.length = 0;
    const secondPath = "/api/other-keepalive-reused";
    let secondClientSocket: NodeNet.Socket | null = null;
    const secondReq = NodeHttp.request({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: secondPath,
      agent,
      headers: { "content-length": 4 },
    });
    secondReq.once("socket", (socket) => {
      secondClientSocket = socket;
    });
    secondReq.flushHeaders();
    const secondElapsed = await waitForClose(secondReq, STALL_TIMEOUT_MS - 40);
    NodeAssert.equal(secondReq.reusedSocket, true);
    NodeAssert.equal(secondClientSocket, firstClientSocket);
    NodeAssert.equal(
      serverSocketsByPath.get(secondPath),
      serverSocketsByPath.get("/api/attachments/upload/keepalive-first"),
    );
    NodeAssert.equal(secondElapsed < STALL_TIMEOUT_MS, true);
    NodeAssert.deepEqual(clientErrorCodes, ["ERR_HTTP_REQUEST_TIMEOUT"]);
  } finally {
    agent.destroy();
  }

  clientErrorCodes.length = 0;
  {
    const raw = NodeNet.connect(port, "127.0.0.1");
    let responses = "";
    const bothResponses = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        raw.destroy();
        reject(new Error(`pipelined uploads did not finish: ${JSON.stringify(responses)}`));
      }, STALL_TIMEOUT_MS + 400);
      raw.on("data", (chunk: Buffer) => {
        responses += chunk.toString("utf8");
        if ((responses.match(/HTTP\/1\.1 204/g) ?? []).length === 2) {
          clearTimeout(timer);
          resolve();
        }
      });
      raw.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      raw.once("close", () => {
        if ((responses.match(/HTTP\/1\.1 204/g) ?? []).length < 2) {
          clearTimeout(timer);
          reject(new Error(`pipelined socket closed early: ${JSON.stringify(responses)}`));
        }
      });
    });

    raw.write(
      "POST /api/attachments/upload/pipe-1 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\n\r\nok" +
        "POST /api/attachments/upload/pipe-2 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 6\r\n\r\naa",
    );
    setTimeout(() => {
      if (!raw.destroyed) raw.write("bb");
    }, 55);
    setTimeout(() => {
      if (!raw.destroyed) raw.write("cc");
    }, 110);

    await bothResponses;
    raw.destroy();
    NodeAssert.equal(
      serverSocketsByPath.get("/api/attachments/upload/pipe-2"),
      serverSocketsByPath.get("/api/attachments/upload/pipe-1"),
    );
    NodeAssert.match(responses, /x-received-bytes: 6/i);
    NodeAssert.deepEqual(clientErrorCodes, []);
  }

  clientErrorCodes.length = 0;
  {
    const raw = NodeNet.connect(port, "127.0.0.1");
    let responses = "";
    raw.on("data", (chunk: Buffer) => {
      responses += chunk.toString("utf8");
    });
    raw.on("error", () => {});
    const startedAt = Date.now();
    const closedAt = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        raw.destroy();
        reject(new Error("stalled second pipelined upload did not close"));
      }, STALL_TIMEOUT_MS + 400);
      raw.once("close", () => {
        clearTimeout(timer);
        resolve(Date.now() - startedAt);
      });
    });

    raw.write(
      "POST /api/attachments/upload/pipe-stall-1 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\n\r\nok" +
        "POST /api/attachments/upload/pipe-stall-2 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 6\r\n\r\naa",
    );

    const elapsed = await closedAt;
    NodeAssert.equal((responses.match(/HTTP\/1\.1 204/g) ?? []).length, 1);
    NodeAssert.equal(
      serverSocketsByPath.get("/api/attachments/upload/pipe-stall-2"),
      serverSocketsByPath.get("/api/attachments/upload/pipe-stall-1"),
    );
    NodeAssert.equal(
      elapsed >= STALL_TIMEOUT_MS - 20,
      true,
      `expected pipelined stall close after ~${STALL_TIMEOUT_MS}ms, got ${elapsed}ms`,
    );
    NodeAssert.deepEqual(clientErrorCodes, []);
  }

  {
    const keepAliveServer = exemptLongUploadsFromRequestTimeout(
      NodeHttp.createServer(
        {
          requestTimeout: REQUEST_TIMEOUT_MS,
          keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
          connectionsCheckingInterval: 10,
        },
        (req, res) => {
          if (req.url === "/api/attachments/upload/early-response") {
            res.writeHead(400).end("bad");
            req.resume();
            return;
          }
          req.resume();
          req.on("end", () => {
            res.writeHead(204).end();
          });
        },
      ),
      KEEP_ALIVE_STALL_TIMEOUT_MS,
    );
    await new Promise<void>((resolve) => keepAliveServer.listen(0, "127.0.0.1", () => resolve()));
    const kaAddress = keepAliveServer.address();
    if (!kaAddress || typeof kaAddress === "string") {
      throw new Error("expected TCP server address");
    }
    try {
      await Promise.all(
        (["normal", "early-response"] as const).map(async (mode) => {
          const raw = NodeNet.connect(kaAddress.port, "127.0.0.1");
          let responseHead = "";
          raw.on("data", (chunk: Buffer) => {
            responseHead += chunk.toString("utf8");
          });
          raw.on("error", () => {});
          const startedAt = Date.now();
          const closedAt = new Promise<number>((resolve, reject) => {
            const timer = setTimeout(() => {
              raw.destroy();
              reject(new Error(`keep-alive socket (${mode}) stayed open past keepAliveTimeout`));
            }, KEEP_ALIVE_DEADLINE_MS);
            raw.once("close", () => {
              clearTimeout(timer);
              resolve(Date.now() - startedAt);
            });
          });

          if (mode === "early-response") {
            raw.write(
              "POST /api/attachments/upload/early-response HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\nConnection: keep-alive\r\n\r\nab",
            );
            await new Promise((resolve) => setTimeout(resolve, 25));
            if (!raw.destroyed) raw.write("cd");
          } else {
            raw.write(
              "POST /api/attachments/upload/normal-keepalive HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok",
            );
          }

          const elapsed = await closedAt;
          NodeAssert.match(
            responseHead,
            mode === "early-response" ? /^HTTP\/1\.1 400 / : /^HTTP\/1\.1 204 /,
          );
          NodeAssert.equal(
            elapsed < KEEP_ALIVE_DEADLINE_MS,
            true,
            `expected ${mode} idle keep-alive socket to close before ${KEEP_ALIVE_DEADLINE_MS}ms, got ${elapsed}ms`,
          );
        }),
      );
    } finally {
      keepAliveServer.close();
    }
  }
} finally {
  server.close();
}

console.log(`longUploadTimeout: ${routeCases.length + 9} checks pass`);
