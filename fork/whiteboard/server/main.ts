// Runs the sync service and HTTP API for the machine's single shared whiteboard.
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodeCrypto from "node:crypto";
import * as NodeStreamConsumers from "node:stream/consumers";
import { InMemorySyncStorage, TLSocketRoom, type RoomSnapshot } from "@tldraw/sync-core";
import type { TLRecord } from "@tldraw/tlschema";
import { WebSocketServer } from "ws";
import { config } from "./config.mjs";
import { normalizeMath } from "../web/mathsplit";
import { boardSchema as schema } from "./schema";

const PERSIST_INTERVAL_MS = 30_000;
const snapshotPath = `${config.dataDir}/room-main.json`;

await NodeFSP.mkdir(config.dataDir, { recursive: true });
let initial: RoomSnapshot | undefined;
try {
  initial = JSON.parse(await NodeFSP.readFile(snapshotPath, "utf8")) as RoomSnapshot;
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
const storage = new InMemorySyncStorage<TLRecord>({ snapshot: initial });
const room = new TLSocketRoom<TLRecord, undefined>({ storage, schema });
let save = Promise.resolve();
let savedClock: number | undefined;

const legacySnapshots = (await NodeFSP.readdir(config.dataDir).catch(() => [])).filter(
  (name) => name.startsWith("room-") && name.endsWith(".json") && name !== "room-main.json",
);
if (legacySnapshots.length > 0) {
  console.warn(
    `whiteboard sync: serving only room-main.json; ${legacySnapshots.length} legacy room snapshot(s) in ${config.dataDir} were left untouched on disk`,
  );
}

function persist() {
  save = save
    .catch(() => undefined)
    .then(async () => {
      const clock = storage.getClock();
      if (clock === savedClock) return;
      const temp = `${snapshotPath}.tmp`;
      await NodeFSP.writeFile(temp, JSON.stringify(storage.getSnapshot()));
      await NodeFSP.rename(temp, snapshotPath);
      savedClock = clock;
    });
  return save;
}

setInterval(() => void persist().catch(console.error), PERSIST_INTERVAL_MS).unref();

function json(res: NodeHttp.ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

function parseHost(raw: string | undefined, protocol: "http:" | "https:" = "http:") {
  if (!raw || /[\s/@\\?#]/.test(raw)) return null;
  try {
    const url = new URL(`${protocol}//${raw}`);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    return { host: url.host, hostname: url.hostname };
  } catch {
    return null;
  }
}

const configuredHost =
  config.host && !["0.0.0.0", "::", "[::]"].includes(config.host)
    ? parseHost(
        config.host.includes(":") && !config.host.startsWith("[")
          ? `[${config.host}]`
          : config.host,
      )?.hostname
    : undefined;

function isAllowedHostname(hostname: string): boolean {
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    (configuredHost !== undefined && hostname === configuredHost)
  )
    return true;
  return config.allowedHosts.some((raw) => {
    const pattern = raw.trim().toLowerCase();
    if (!pattern) return false;
    return pattern.length > 1 && pattern.startsWith(".")
      ? hostname === pattern.slice(1) || hostname.endsWith(pattern)
      : hostname === pattern;
  });
}

function isAllowedRequest(req: NodeHttp.IncomingMessage): boolean {
  const hostHeader = req.headers.host;
  const parsedHost = parseHost(hostHeader);
  if (!parsedHost || !isAllowedHostname(parsedHost.hostname)) return false;
  const rawOrigin = req.headers.origin;
  if (rawOrigin === undefined) return true;
  let origin: URL;
  try {
    origin = new URL(rawOrigin);
  } catch {
    return false;
  }
  if (
    (origin.protocol !== "http:" && origin.protocol !== "https:") ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  )
    return false;
  const expected = parseHost(hostHeader, origin.protocol);
  return expected !== null && origin.host === expected.host;
}

const server = NodeHttp.createServer(async (req, res) => {
  try {
    if (!isAllowedRequest(req)) return json(res, 403, { error: "forbidden" });
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/api/board")
      return json(
        res,
        200,
        room.getCurrentSnapshot().documents.map((entry) => entry.state),
      );
    if (req.method !== "POST" || url.pathname !== "/api/board/edit")
      return json(res, 404, { error: "not found" });
    if (url.searchParams.has("room"))
      return json(res, 400, {
        error: "room query parameter is not supported; omit room and use pages instead",
      });
    const contentType = req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType !== "application/json")
      return json(res, 415, { error: "content-type must be application/json" });
    const body = JSON.parse(await NodeStreamConsumers.text(req)) as {
      puts: Array<{ typeName?: string; props?: { richText?: unknown } }>;
      deletes: string[];
    };
    const puts = body.puts.map((record) => {
      const candidate = structuredClone(record);
      if (candidate.typeName === "shape" && candidate.props?.richText)
        candidate.props.richText = normalizeMath(candidate.props.richText);
      const recordType =
        candidate.typeName && schema.types[candidate.typeName as keyof typeof schema.types];
      if (!recordType) throw new Error(`unknown record type: ${String(candidate.typeName)}`);
      return recordType.validate(candidate) as TLRecord;
    });
    await room.updateStore((store) => {
      for (const record of puts) store.put(record);
      for (const id of body.deletes) store.delete(id);
    });
    await persist();
    json(res, 200, { ok: true });
  } catch (error) {
    json(res, 400, { error: error instanceof Error ? error.message : String(error) });
  }
});

const sockets = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  if (!isAllowedRequest(req)) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== "/connect") return socket.destroy();
  sockets.handleUpgrade(req, socket, head, (ws) =>
    room.handleSocketConnect({
      sessionId: url.searchParams.get("sessionId") ?? NodeCrypto.randomUUID(),
      socket: ws,
    }),
  );
});

async function stop() {
  await persist();
  room.close();
  server.close(() => process.exit(0));
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
server.listen(config.port, config.host, () =>
  console.log(`whiteboard sync listening on ${config.host}:${config.port}`),
);
