// Runs the real wb CLI against a real sync server in a throwaway HOME; run with `npm test`.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const root = NodePath.dirname(import.meta.dirname);
const home = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/wb-check-`);
const port = await new Promise((resolve) => {
  const probe = NodeNet.createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});
NodeFS.mkdirSync(`${home}/.whiteboard`);
NodeFS.writeFileSync(
  `${home}/.whiteboard/config.json`,
  JSON.stringify({
    port,
    dataDir: `${home}/.whiteboard/data`,
    allowedHosts: [".ts.net", "board.example.com"],
  }),
);
const env = { ...process.env, HOME: home };

const server = NodeChildProcess.spawn(process.execPath, ["--import", "tsx", "server/main.ts"], {
  cwd: root,
  env,
  stdio: ["ignore", "pipe", "inherit"],
});
const stopped = new Promise((resolve) => server.once("exit", resolve));
await new Promise((resolve, reject) => {
  server.stdout.on("data", (chunk) => String(chunk).includes("listening") && resolve());
  server.once("exit", (code) => reject(new Error(`sync server exited with ${code}`)));
});

function wb(args, input) {
  const run = NodeChildProcess.spawnSync(process.execPath, ["tools/wb.mjs", ...args], {
    cwd: root,
    env,
    input,
    encoding: "utf8",
  });
  return {
    status: run.status,
    stderr: run.stderr,
    json: run.status === 0 ? JSON.parse(run.stdout) : undefined,
  };
}
const ok = (args, input) => {
  const run = wb(args, input);
  NodeAssert.equal(run.status, 0, `wb ${args.join(" ")} exits 0: ${run.stderr}`);
  return run.json;
};
const exact = (n) => Math.round(n * 1e6) / 1e6 + 0;
const hits = (region) =>
  ok(["read", region])
    .map((entry) => entry.id)
    .sort();

const shape = (id, type, parentId, x, y, props) => ({
  id: `shape:${id}`,
  typeName: "shape",
  type,
  parentId,
  index: "a1",
  x,
  y,
  rotation: 0,
  isLocked: false,
  opacity: 1,
  meta: {},
  props,
});
const doc = { type: "doc", attrs: { dir: "auto" }, content: [] };
const geo = (w, h) => ({
  geo: "rectangle",
  dash: "draw",
  url: "",
  w,
  h,
  growY: 0,
  scale: 1,
  flipX: false,
  flipY: false,
  labelColor: "black",
  color: "black",
  fill: "none",
  size: "m",
  font: "draw",
  align: "middle",
  verticalAlign: "middle",
  richText: doc,
});
const note = {
  color: "yellow",
  labelColor: "black",
  size: "m",
  font: "draw",
  fontSizeAdjustment: null,
  align: "middle",
  verticalAlign: "middle",
  growY: 0,
  url: "",
  richText: doc,
  scale: 1,
  textLastEditedBy: null,
};
const arrow = {
  kind: "arc",
  labelColor: "black",
  color: "black",
  fill: "none",
  dash: "draw",
  size: "m",
  arrowheadStart: "none",
  arrowheadEnd: "arrow",
  font: "draw",
  start: { x: 0, y: 0 },
  end: { x: 100, y: 0 },
  bend: 0,
  richText: doc,
  labelPosition: 0.5,
  scale: 1,
  elbowMidPoint: 0.5,
};
const binding = (arrowId, shapeId, overrides = {}) => ({
  id: `binding:${arrowId}-${overrides.terminal ?? "end"}`,
  typeName: "binding",
  type: "arrow",
  fromId: `shape:${arrowId}`,
  toId: `shape:${shapeId}`,
  props: {
    terminal: "end",
    normalizedAnchor: { x: 0.5, y: 0.5 },
    isExact: false,
    isPrecise: false,
    snap: "none",
    ...overrides,
  },
  meta: {},
});
const frame = (w, h) => ({ w, h, name: "Frame", color: "black" });

let checked = 0;
try {
  {
    const snapshot = `${home}/.whiteboard/data/room-main.json`;
    NodeFS.mkdirSync(snapshot);
    const record = shape("retry", "note", "page:page", 0, 0, note);
    const failed = wb(["write-raw"], JSON.stringify({ puts: [record] }));
    NodeAssert.notEqual(failed.status, 0, "a failed save is reported to the caller");
    NodeFS.rmdirSync(snapshot);
    ok(["write-raw"], "{}");
    const saved = JSON.parse(NodeFS.readFileSync(snapshot, "utf8"));
    NodeAssert.ok(
      saved.documents.some(({ state }) => state.id === record.id),
      "retry saves the edit",
    );
    const before = NodeFS.statSync(snapshot);
    ok(["write-raw"], "{}");
    NodeAssert.equal(
      NodeFS.statSync(snapshot).ino,
      before.ino,
      "an idle save leaves the file alone",
    );
    ok(["delete", record.id]);
    checked++;
  }

  // Deleting a group or frame takes its children and the arrow bindings to them along.
  {
    ok(
      ["write-raw"],
      JSON.stringify({
        puts: [
          shape("group", "group", "page:page", 0, 0, {}),
          shape("a", "geo", "shape:group", 0, 0, geo(100, 100)),
          shape("b", "geo", "shape:group", 300, 0, geo(100, 100)),
          shape("link", "arrow", "shape:group", 100, 50, { ...arrow, end: { x: 200, y: 0 } }),
          shape("frame", "frame", "page:page", 0, 400, frame(400, 300)),
          shape("framed", "note", "shape:frame", 20, 20, note),
          shape("keep", "geo", "page:page", 0, 900, geo(100, 100)),
          shape("outside", "arrow", "page:page", 0, 800, arrow),
          binding("link", "b"),
          binding("outside", "a"),
        ],
      }),
    );
    const gone = ["a", "b", "frame", "framed", "group", "link"].map((id) => `shape:${id}`);
    const { deleted } = ok(["delete", "shape:group", "shape:frame"]);
    const left = ok(["read-raw"]);
    NodeAssert.deepEqual(
      left.filter((record) => gone.includes(record.id)).map((record) => record.id),
      [],
      "no deleted container or child is left",
    );
    NodeAssert.deepEqual(
      left.filter((record) => record.typeName === "binding"),
      [],
      "no binding to a deleted shape is left",
    );
    NodeAssert.deepEqual(
      ok(["read"])
        .map((item) => item.id)
        .sort(),
      ["shape:keep", "shape:outside"],
      "wb read lists the shapes outside the deleted containers, the arrow bound into one too",
    );
    NodeAssert.equal(ok(["pages"])[0].shapes, 2, "wb pages counts the remaining shapes");
    NodeAssert.deepEqual(deleted.sort(), gone, "wb delete names every shape it deleted");
    checked++;
  }

  // Legacy ?room= edits return HTTP 400 instead of writing to the shared board.
  {
    const edit = await fetch(`http://127.0.0.1:${port}/api/board/edit?room=other`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ puts: [], deletes: [] }),
    });
    NodeAssert.equal(edit.status, 400, "POST /api/board/edit?room=... returns 400");
    checked++;
  }

  // A board that already holds a shape whose parent is gone still reads.
  {
    ok(
      ["write-raw"],
      JSON.stringify({ puts: [shape("orphan", "note", "shape:missing", 0, 0, note)] }),
    );
    NodeAssert.deepEqual(
      ok(["read"])
        .map((item) => item.id)
        .sort(),
      ["shape:keep", "shape:outside"],
      "wb read skips the orphan",
    );
    NodeAssert.equal(ok(["pages"])[0].shapes, 2, "wb pages skips the orphan");
    ok(["delete", "shape:orphan"]);
    checked++;
  }

  // Shapes inside a group or a rotated frame read and write in page coordinates.
  {
    ok(
      ["write-raw"],
      JSON.stringify({
        puts: [
          shape("g", "group", "page:page", 500, 300, {}),
          shape("r", "geo", "shape:g", 10, 20, geo(200, 120)),
          shape("e", "geo", "shape:g", 300, 0, geo(100, 100)),
          { ...shape("f", "frame", "page:page", 1000, 0, frame(300, 400)), rotation: Math.PI / 2 },
          shape("n", "note", "shape:f", 20, 10, note),
          shape("fa", "arrow", "shape:f", 100, 300, { ...arrow, end: { x: 50, y: 0 } }),
        ],
      }),
    );
    const item = (id) => {
      const found = ok(["read"]).find((entry) => entry.id === `shape:${id}`);
      return {
        x: exact(found.x),
        y: exact(found.y),
        rotation: found.rotation,
        ...(found.start && {
          start: { x: exact(found.start.x), y: exact(found.start.y) },
          end: { x: exact(found.end.x), y: exact(found.end.y) },
        }),
      };
    };

    NodeAssert.deepEqual(
      item("r"),
      { x: 510, y: 320, rotation: 0 },
      "group child at page position",
    );
    NodeAssert.deepEqual(
      item("n"),
      { x: 990, y: 20, rotation: 90 },
      "rotated frame child at page position and rotation",
    );
    NodeAssert.deepEqual(
      item("fa"),
      { x: 700, y: 100, rotation: 90, start: { x: 700, y: 100 }, end: { x: 700, y: 150 } },
      "rotated frame arrow endpoints in page coordinates",
    );
    NodeAssert.deepEqual(hits("600,380,10,10"), ["shape:g", "shape:r"], "region finds group child");
    NodeAssert.deepEqual(
      hits("850,420,10,10"),
      ["shape:g"],
      "group box is the union of its children's boxes",
    );
    NodeAssert.deepEqual(
      hits("880,100,10,10"),
      ["shape:f", "shape:n"],
      "region finds rotated frame child",
    );
    NodeAssert.deepEqual(
      hits("100,100,10,10"),
      [],
      "region at a child's local position finds nothing",
    );

    NodeAssert.deepEqual(
      ok(["write", "--id", "shape:r", "--at", "600,350"]),
      { id: "shape:r", x: 600, y: 350, w: 200, h: 120 },
      "write prints the page position it was given",
    );
    NodeAssert.deepEqual(
      item("r"),
      { x: 600, y: 350, rotation: 0 },
      "group child moved in page coordinates",
    );
    ok(["write", "--id", "shape:n", "--at", "900,50", "--rotate", "45"]);
    NodeAssert.deepEqual(
      item("n"),
      { x: 900, y: 50, rotation: 45 },
      "rotated frame child moved and turned in page coordinates",
    );
    ok(["write", "--id", "shape:fa", "--at", "650,100", "--to", "650,200"]);
    NodeAssert.deepEqual(
      item("fa"),
      { x: 650, y: 100, rotation: 90, start: { x: 650, y: 100 }, end: { x: 650, y: 200 } },
      "rotated frame arrow endpoints set in page coordinates",
    );
    // At 10 degrees, unlike 90, converting to page coordinates and back changes the stored numbers.
    ok(["write", "--id", "shape:f", "--rotate", "10"]);
    const stored = () => {
      const { x, y, rotation } = ok(["read-raw"]).find((record) => record.id === "shape:n");
      return { x, y, rotation };
    };
    const placed = stored();
    ok(["write", "--id", "shape:n", "--color", "red"]);
    NodeAssert.deepEqual(stored(), placed, "an edit that moves nothing keeps the stored position");
    checked++;
  }

  // A shape whose parent page is missing (direct or via a container) is skipped by wb read and wb pages.
  {
    ok(
      ["write-raw"],
      JSON.stringify({
        puts: [
          shape("pageOrphan", "note", "page:missing", 0, 0, note),
          shape("pageOrphanGroup", "group", "page:missing", 0, 0, {}),
          shape("pageOrphanChild", "note", "shape:pageOrphanGroup", 10, 10, note),
        ],
      }),
    );
    const ids = ok(["read"]).map((item) => item.id);
    NodeAssert.equal(ids.includes("shape:pageOrphan"), false, "wb read skips missing-page shape");
    NodeAssert.equal(
      ids.includes("shape:pageOrphanGroup"),
      false,
      "wb read skips missing-page group",
    );
    NodeAssert.equal(
      ids.includes("shape:pageOrphanChild"),
      false,
      "wb read skips nested shape under missing page",
    );
    NodeAssert.equal(ok(["pages"])[0].shapes, ids.length, "wb pages skips shapes on missing pages");
    ok(["delete", "shape:pageOrphan", "shape:pageOrphanGroup"]);
    checked++;
  }

  // Deleting the last child of a nested group leaves an empty group that does not corrupt its parent's bounds.
  {
    ok(
      ["write-raw"],
      JSON.stringify({
        puts: [
          shape("outer", "group", "page:page", 2000, 0, {}),
          shape("inner", "group", "shape:outer", 100, 0, {}),
          shape("leaf", "geo", "shape:inner", 0, 0, geo(80, 80)),
          shape("sibling", "geo", "shape:outer", 300, 50, geo(100, 100)),
        ],
      }),
    );
    ok(["delete", "shape:leaf"]);
    NodeAssert.deepEqual(
      hits("2320,70,10,10"),
      ["shape:outer", "shape:sibling"],
      "region read finds outer group and remaining child despite empty nested group",
    );
    NodeAssert.deepEqual(hits("2110,10,10,10"), [], "empty nested group matches no region");
    ok(["delete", "shape:outer"]);
    checked++;
  }

  // Deleting a bound target saves each unbound arrow terminal at its bound position instead of a stale draw-time point.
  {
    ok(
      ["write-raw"],
      JSON.stringify({
        puts: [
          shape("tKeep", "geo", "page:page", 0, 1500, geo(100, 100)),
          shape("tGroup", "group", "page:page", 400, 1200, {}),
          shape("tBox", "geo", "shape:tGroup", 100, 50, geo(100, 80)),
          {
            ...shape("rotTarget", "geo", "page:page", 300, 1400, geo(100, 60)),
            rotation: Math.PI / 2,
          },
          shape("aEnd", "arrow", "page:page", 100, 1100, {
            ...arrow,
            start: { x: 0, y: 0 },
            end: { x: 10, y: 0 },
          }),
          {
            ...shape("aFrame", "frame", "page:page", 700, 1500, frame(300, 300)),
            rotation: Math.PI / 2,
          },
          shape("aBoth", "arrow", "shape:aFrame", 10, 20, {
            ...arrow,
            start: { x: 0, y: 0 },
            end: { x: 10, y: 0 },
          }),
          binding("aEnd", "tKeep", { terminal: "start" }),
          binding("aEnd", "tBox", {
            terminal: "end",
            isPrecise: false,
            normalizedAnchor: { x: 0.1, y: 0.9 },
          }),
          binding("aBoth", "rotTarget", {
            terminal: "start",
            isPrecise: true,
            normalizedAnchor: { x: 0.2, y: 0.5 },
          }),
          binding("aBoth", "tBox", {
            terminal: "end",
            isPrecise: true,
            normalizedAnchor: { x: 1, y: 0.25 },
          }),
        ],
      }),
    );
    ok(["delete", "shape:tGroup", "shape:rotTarget"]);
    const ends = (id) => {
      const found = ok(["read"]).find((entry) => entry.id === `shape:${id}`);
      return {
        start: { x: exact(found.start.x), y: exact(found.start.y) },
        end: { x: exact(found.end.x), y: exact(found.end.y) },
      };
    };
    NodeAssert.deepEqual(
      ends("aEnd"),
      { start: { x: 100, y: 1100 }, end: { x: 550, y: 1290 } },
      "imprecise bound end saves target center while surviving start stays untouched",
    );
    NodeAssert.deepEqual(
      ends("aBoth"),
      { start: { x: 270, y: 1420 }, end: { x: 600, y: 1270 } },
      "rotated arrow saves both precise bound endpoints across rotated and grouped targets",
    );
    const remainingBindings = ok(["read-raw"])
      .filter((record) => record.typeName === "binding")
      .map((record) => record.id);
    NodeAssert.deepEqual(
      remainingBindings,
      ["binding:aEnd-start"],
      "only the binding to the surviving shape remains",
    );
    ok(["delete", "shape:tKeep", "shape:aEnd", "shape:aFrame"]);
    checked++;
  }

  // Sync server rejects disallowed Host/Origin headers and non-JSON edits on HTTP and WebSocket.
  {
    const request = (path, { method = "GET", headers = {}, body } = {}) =>
      new Promise((resolve, reject) => {
        const req = NodeHttp.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            data += chunk;
          });
          res.on("end", () => resolve({ status: res.statusCode, body: data }));
        });
        req.on("error", reject);
        if (body !== undefined) req.write(body);
        req.end();
      });
    const { WebSocket } = await import("ws");
    const tryWs = (headers, path = "/connect") =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
        ws.once("open", () => {
          ws.close();
          resolve();
        });
        ws.once("error", reject);
      });

    const emptyEdit = JSON.stringify({ puts: [], deletes: [] });
    const crossOriginEdit = await request("/api/board/edit", {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "text/plain" },
      body: emptyEdit,
    });
    NodeAssert.equal(crossOriginEdit.status, 403, "cross-origin POST /api/board/edit returns 403");

    const plainTextEdit = await request("/api/board/edit", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: emptyEdit,
    });
    NodeAssert.equal(plainTextEdit.status, 415, "non-JSON POST /api/board/edit returns 415");

    const rebindGet = await request("/api/board", {
      headers: { host: `evil.example:${port}` },
    });
    NodeAssert.equal(rebindGet.status, 403, "disallowed Host on GET /api/board returns 403");

    const crossOriginGet = await request("/api/board", {
      headers: { origin: "https://evil.example" },
    });
    NodeAssert.equal(crossOriginGet.status, 403, "disallowed Origin on GET /api/board returns 403");

    const allowedExact = await request("/api/board/edit", {
      method: "POST",
      headers: {
        host: "board.example.com",
        origin: "https://board.example.com",
        "content-type": "application/json",
      },
      body: emptyEdit,
    });
    NodeAssert.equal(allowedExact.status, 200, "same-host allowedHosts exact match succeeds");

    const allowedSubdomain = await request("/api/board/edit", {
      method: "POST",
      headers: {
        host: "box.ts.net",
        origin: "https://box.ts.net",
        "content-type": "application/json",
      },
      body: emptyEdit,
    });
    NodeAssert.equal(allowedSubdomain.status, 200, "same-host allowedHosts subdomain succeeds");

    const crossSubdomain = await request("/api/board/edit", {
      method: "POST",
      headers: {
        host: "box.ts.net",
        origin: "https://other.ts.net",
        "content-type": "application/json",
      },
      body: emptyEdit,
    });
    NodeAssert.equal(crossSubdomain.status, 403, "cross-subdomain Origin is rejected");

    const lanIpGet = await request("/api/board", {
      headers: { host: `192.0.2.10:${port}` },
    });
    NodeAssert.equal(lanIpGet.status, 200, "non-loopback IPv4 Host on GET /api/board returns 200");

    const lanIpEdit = await request("/api/board/edit", {
      method: "POST",
      headers: {
        host: `192.0.2.10:${port}`,
        origin: `http://192.0.2.10:${port}`,
        "content-type": "application/json",
      },
      body: emptyEdit,
    });
    NodeAssert.equal(
      lanIpEdit.status,
      200,
      "same-origin non-loopback IPv4 POST /api/board/edit returns 200",
    );

    const lanIpCrossOrigin = await request("/api/board", {
      headers: { host: `192.0.2.10:${port}`, origin: "https://evil.example" },
    });
    NodeAssert.equal(
      lanIpCrossOrigin.status,
      403,
      "cross-origin GET /api/board against non-loopback IPv4 returns 403",
    );

    const ipv6Get = await request("/api/board", {
      headers: { host: `[2001:db8::1]:${port}` },
    });
    NodeAssert.equal(ipv6Get.status, 200, "non-loopback IPv6 Host on GET /api/board returns 200");

    await NodeAssert.rejects(
      tryWs({ origin: "https://evil.example" }),
      "cross-origin WS /connect is rejected",
    );
    await NodeAssert.rejects(tryWs({ origin: "null" }), "null Origin WS /connect is rejected");
    await NodeAssert.rejects(
      tryWs({ origin: "http://localhost:1" }),
      "cross-port loopback WS /connect is rejected",
    );
    await NodeAssert.rejects(
      tryWs({ host: `evil.example:${port}`, origin: `http://evil.example:${port}` }),
      "disallowed Host WS /connect is rejected",
    );
    await NodeAssert.rejects(
      tryWs({ host: `192.0.2.10:${port}`, origin: "https://evil.example" }),
      "cross-origin WS /connect against non-loopback IPv4 is rejected",
    );
    await NodeAssert.rejects(
      tryWs({ origin: "https://evil.example" }, "//"),
      "cross-origin malformed WS URL is rejected without crashing",
    );
    await NodeAssert.rejects(
      tryWs({ host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` }, "//"),
      "allowed-origin malformed WS URL is rejected without crashing",
    );
    await tryWs({ host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` });
    await tryWs({ host: `192.0.2.10:${port}`, origin: `http://192.0.2.10:${port}` });
    await tryWs({ host: `[2001:db8::1]:${port}`, origin: `http://[2001:db8::1]:${port}` });
    await tryWs({ host: "box.ts.net", origin: "https://box.ts.net" });
    checked++;
  }

  // wb delete rejects empty arguments, unknown ids, and non-shape records without deleting anything.
  {
    ok(
      ["write-raw"],
      JSON.stringify({ puts: [shape("keepCheck", "note", "page:page", 0, 0, note)] }),
    );
    const noArgs = wb(["delete"]);
    NodeAssert.notEqual(noArgs.status, 0, "wb delete with no ids exits non-zero");
    const unknown = wb(["delete", "shape:missing"]);
    NodeAssert.notEqual(unknown.status, 0, "wb delete with unknown id exits non-zero");
    NodeAssert.match(unknown.stderr, /shape:missing/);
    const partial = wb(["delete", "shape:keepCheck", "shape:missing"]);
    NodeAssert.notEqual(partial.status, 0, "wb delete with mixed valid and missing ids fails");
    NodeAssert.ok(
      ok(["read"]).some((item) => item.id === "shape:keepCheck"),
      "failed wb delete leaves existing shapes untouched",
    );
    const nonShape = wb(["delete", "page:page"]);
    NodeAssert.notEqual(nonShape.status, 0, "wb delete refuses non-shape record ids");
    NodeAssert.ok(
      ok(["read-raw"]).some((record) => record.id === "page:page"),
      "refused wb delete leaves page record untouched",
    );
    ok(["delete", "shape:keepCheck"]);
    checked++;
  }
} finally {
  server.kill("SIGTERM");
  await stopped;
  NodeFS.rmSync(home, { recursive: true, force: true });
}

console.log(`wb: ${checked} checks pass`);
