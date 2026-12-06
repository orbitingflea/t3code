// @effect-diagnostics nodeBuiltinImport:off -- worker_threads reads the native session log off the event loop.
import * as NodeWorkerThreads from "node:worker_threads";

import type {
  AcpPromptHistoryReadMode,
  AcpPromptHistorySnapshot,
} from "@t3tools/provider-acp/server/adapter";
import * as Effect from "effect/Effect";

import type { AntigravityStateLocation } from "../antigravityCliRuntime/antigravityStateContainer.ts";

const NATIVE_SESSION_ID = /^[\w-]+$/;
const HISTORY_READ_TIMEOUT_MS = 1_000;

// Inline worker source matches nodeSqliteClient.ts so bundles and single-executable builds need no extra file.
const promptHistoryWorkerSource = `
const { parentPort } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

function kmpPrefixTable(needle) {
  const table = new Int32Array(needle.length);
  let j = 0;
  for (let i = 1; i < needle.length; i++) {
    while (j > 0 && needle[i] !== needle[j]) j = table[j - 1];
    if (needle[i] === needle[j]) j++;
    table[i] = j;
  }
  return table;
}

function kmpContains(haystack, needle) {
  if (needle.length === 0) return true;
  if (needle.length > haystack.length) return false;
  const table = kmpPrefixTable(needle);
  let j = 0;
  for (let i = 0; i < haystack.length; i++) {
    while (j > 0 && haystack[i] !== needle[j]) j = table[j - 1];
    if (haystack[i] === needle[j]) {
      j++;
      if (j === needle.length) return true;
    }
  }
  return false;
}

function payloadBytes(payload) {
  if (payload === null || payload === undefined) return null;
  if (payload instanceof Uint8Array) return payload;
  if (typeof payload === "string") return Buffer.from(payload, "utf8");
  return null;
}

function frameRow(hash, idx, status, bytes) {
  const statusStr = status === null || status === undefined ? "null" : String(status);
  hash.update(String(idx) + ":" + statusStr + ":" + String(bytes.byteLength) + ":");
  hash.update(bytes);
  hash.update("\\0");
}

function readSnapshot(root, appFolder, sessionId, mode) {
  let current;
  let segments;
  if (appFolder === "antigravity-acp") {
    try {
      current = fs.realpathSync(root);
    } catch (error) {
      return error && error.code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
    }
    segments = ["antigravity-acp", "conversations", sessionId + ".db"];
  } else if (appFolder === "antigravity-cli") {
    try {
      current = fs.realpathSync(path.join(root, "antigravity-cli", "conversations"));
    } catch (error) {
      return error && error.code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
    }
    try {
      const containerStat = fs.lstatSync(current, { bigint: true });
      if (!containerStat.isDirectory()) return { kind: "unreadable" };
    } catch (error) {
      return error && error.code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
    }
    segments = [sessionId + ".db"];
  } else {
    return { kind: "unreadable" };
  }
  let beforeStat;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\\\")
    ) {
      return { kind: "unreadable" };
    }
    current = path.join(current, segment);
    try {
      beforeStat = fs.lstatSync(current, { bigint: true });
    } catch (error) {
      return error && error.code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
    }
    if (beforeStat.isSymbolicLink()) return { kind: "unreadable" };
    const expectFile = i === segments.length - 1;
    if (expectFile ? !beforeStat.isFile() : !beforeStat.isDirectory()) {
      return { kind: "unreadable" };
    }
  }
  try {
    if (fs.realpathSync(current) !== current) return { kind: "unreadable" };
  } catch (error) {
    return error && error.code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
  let db;
  try {
    db = new DatabaseSync(current, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 100");
    db.exec("BEGIN");
    let inTx = true;
    try {
      const hasSteps = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
        .get();
      if (hasSteps === undefined) return { kind: "unreadable" };
      const stepCols = new Set(
        db
          .prepare("PRAGMA table_info(steps)")
          .all()
          .map((row) => String(row.name))
      );
      if (
        !stepCols.has("idx") ||
        !stepCols.has("step_type") ||
        !stepCols.has("status") ||
        !stepCols.has("step_payload")
      ) {
        return { kind: "unreadable" };
      }
      const summary = db
        .prepare(
          "SELECT COUNT(*) AS stepCount, MAX(idx) AS maxIdx, " +
            "SUM(CASE WHEN step_type = 23 OR status = 5 THEN 1 ELSE 0 END) AS compactionCount, " +
            "MAX(CASE WHEN step_type = 23 OR status = 5 THEN idx ELSE NULL END) AS maxCompactionIdx " +
            "FROM steps"
        )
        .get();
      const stepCount = Number(summary && summary.stepCount ? summary.stepCount : 0);
      let result;
      if (stepCount === 0) {
        result = { kind: "empty" };
      } else {
        if (typeof summary.maxIdx !== "number") return { kind: "unreadable" };
        const tipIdx = summary.maxIdx;
        const compactionCount = Number(summary.compactionCount || 0);
        const boundary =
          compactionCount > 0 && typeof summary.maxCompactionIdx === "number"
            ? summary.maxCompactionIdx
            : -1;
        const compacted = compactionCount > 0;
        const epoch =
          beforeStat.dev.toString() +
          ":" +
          beforeStat.ino.toString() +
          ":" +
          String(boundary) +
          ":" +
          String(compactionCount);
        if (!mode) {
          result = { kind: "present", epoch, compacted, tipIdx };
        } else if (mode.kind === "verifyCursor") {
          const agg = db
            .prepare(
              "SELECT " +
                "SUM(CASE WHEN step_type = 17 THEN 1 ELSE 0 END) AS errorCount, " +
                "SUM(CASE WHEN step_type = 15 THEN 1 ELSE 0 END) AS plannerCount, " +
                "SUM(CASE WHEN step_type = 15 AND (status IS NULL OR status != 3) THEN 1 ELSE 0 END) AS nonDonePlannerCount " +
                "FROM steps WHERE idx > ?"
            )
            .get(mode.stepCursor);
          const fullHash = crypto.createHash("sha256");
          let lastUiIdx = -1;
          let lastUiStatus = null;
          const stmt = db.prepare(
            "SELECT idx, status, step_payload FROM steps WHERE idx > ? AND step_type = 14 ORDER BY idx ASC"
          );
          const iterator = stmt.iterate(boundary);
          try {
            for (const row of iterator) {
              if (typeof row.idx !== "number") return { kind: "unreadable" };
              const bytes = payloadBytes(row.step_payload);
              if (bytes === null) return { kind: "unreadable" };
              frameRow(fullHash, row.idx, row.status, bytes);
              lastUiIdx = row.idx;
              lastUiStatus = typeof row.status === "number" ? row.status : null;
            }
          } finally {
            try { iterator.return(); } catch {}
          }
          const historyDigest = fullHash.digest("base64url");
          const cursorStillValid =
            Number(agg && agg.errorCount ? agg.errorCount : 0) === 0 &&
            Number(agg && agg.plannerCount ? agg.plannerCount : 0) >= 1 &&
            Number(agg && agg.nonDonePlannerCount ? agg.nonDonePlannerCount : 0) === 0 &&
            lastUiIdx === mode.stepCursor &&
            lastUiStatus === 3 &&
            historyDigest === mode.historyDigest;
          result = { kind: "present", epoch, compacted, tipIdx, cursorStillValid };
        } else if (mode.kind === "verifyPrompt") {
          const agg = db
            .prepare(
              "SELECT " +
                "SUM(CASE WHEN step_type = 17 THEN 1 ELSE 0 END) AS errorCount, " +
                "SUM(CASE WHEN step_type = 15 AND (status IS NULL OR status != 3) THEN 1 ELSE 0 END) AS nonDonePlannerCount, " +
                "SUM(CASE WHEN step_type = 14 THEN 1 ELSE 0 END) AS uiCountAfterBeforeTip " +
                "FROM steps WHERE idx > ?"
            )
            .get(mode.beforeTipIdx);
          const needles = (mode.requiredTexts || [])
            .filter((t) => typeof t === "string" && t.length > 0)
            .map((t) => Buffer.from(t, "utf8"));
          const fullHash = crypto.createHash("sha256");
          const prefixHash =
            typeof mode.expectedPrefixDigest === "string"
              ? crypto.createHash("sha256")
              : null;
          let newUiPostBoundaryCount = 0;
          let newUi = null;
          const stmt = db.prepare(
            "SELECT idx, status, step_payload FROM steps WHERE idx > ? AND step_type = 14 ORDER BY idx ASC"
          );
          const iterator = stmt.iterate(boundary);
          try {
            for (const row of iterator) {
              if (typeof row.idx !== "number") return { kind: "unreadable" };
              const bytes = payloadBytes(row.step_payload);
              if (bytes === null) return { kind: "unreadable" };
              frameRow(fullHash, row.idx, row.status, bytes);
              if (prefixHash !== null && row.idx <= mode.beforeTipIdx) {
                frameRow(prefixHash, row.idx, row.status, bytes);
              }
              if (row.idx > mode.beforeTipIdx) {
                newUiPostBoundaryCount += 1;
                if (newUiPostBoundaryCount === 1) {
                  let matchesRequired = true;
                  for (let n = 0; n < needles.length; n++) {
                    if (!kmpContains(bytes, needles[n])) {
                      matchesRequired = false;
                      break;
                    }
                  }
                  newUi = {
                    idx: row.idx,
                    status: typeof row.status === "number" ? row.status : null,
                    matchesRequired,
                  };
                }
              }
            }
          } finally {
            try { iterator.return(); } catch {}
          }
          const baseOk =
            Number(agg && agg.errorCount ? agg.errorCount : 0) === 0 &&
            Number(agg && agg.nonDonePlannerCount ? agg.nonDonePlannerCount : 0) === 0 &&
            Number(agg && agg.uiCountAfterBeforeTip ? agg.uiCountAfterBeforeTip : 0) === 1 &&
            newUiPostBoundaryCount === 1 &&
            newUi !== null &&
            newUi.status === 3 &&
            newUi.matchesRequired;
          const hasFollowingPlanner =
            baseOk &&
            db
              .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = 15 LIMIT 1")
              .get(newUi.idx) !== undefined;
          const prefixMatches =
            prefixHash !== null && prefixHash.digest("base64url") === mode.expectedPrefixDigest;
          result = hasFollowingPlanner
            ? {
                kind: "present",
                epoch,
                compacted,
                tipIdx,
                verifiedPrompt: {
                  stepCursor: newUi.idx,
                  historyDigest: fullHash.digest("base64url"),
                  prefixMatches,
                },
              }
            : { kind: "present", epoch, compacted, tipIdx };
        } else {
          return { kind: "unreadable" };
        }
      }
      const afterStat = fs.lstatSync(current, { bigint: true });
      if (
        afterStat.isSymbolicLink() ||
        !afterStat.isFile() ||
        afterStat.dev !== beforeStat.dev ||
        afterStat.ino !== beforeStat.ino
      ) {
        return { kind: "unreadable" };
      }
      db.exec("COMMIT");
      inTx = false;
      return result;
    } finally {
      if (inTx) {
        try { db.exec("ROLLBACK"); } catch {}
      }
    }
  } catch {
    return { kind: "unreadable" };
  } finally {
    if (db !== undefined) {
      try { db.close(); } catch {}
    }
  }
}

parentPort.on("message", (request) => {
  const snapshot = readSnapshot(request.root, request.appFolder, request.sessionId, request.mode);
  parentPort.postMessage({ id: request.id, snapshot });
});
`;

interface PendingHistoryRequest {
  readonly finish: (snapshot: AcpPromptHistorySnapshot) => void;
}

interface HistoryWorkerInstance {
  readonly worker: NodeWorkerThreads.Worker;
  readonly pending: Map<number, PendingHistoryRequest>;
  terminated: boolean;
}

let activeHistoryWorker: HistoryWorkerInstance | undefined;
let nextHistoryRequestId = 1;

function terminateHistoryWorker(instance: HistoryWorkerInstance): void {
  if (instance.terminated) return;
  instance.terminated = true;
  if (activeHistoryWorker === instance) {
    activeHistoryWorker = undefined;
  }
  const inFlight = [...instance.pending.values()];
  instance.pending.clear();
  for (const request of inFlight) {
    request.finish({ kind: "unreadable" });
  }
  void instance.worker.terminate();
}

function ensureHistoryWorker(): HistoryWorkerInstance {
  if (activeHistoryWorker !== undefined && !activeHistoryWorker.terminated) {
    return activeHistoryWorker;
  }
  const worker = new NodeWorkerThreads.Worker(promptHistoryWorkerSource, { eval: true });
  worker.unref();
  const instance: HistoryWorkerInstance = {
    worker,
    pending: new Map(),
    terminated: false,
  };
  worker.on(
    "message",
    (reply: { readonly id: number; readonly snapshot: AcpPromptHistorySnapshot }) => {
      const request = instance.pending.get(reply.id);
      if (request === undefined) return;
      request.finish(reply.snapshot);
    },
  );
  worker.on("error", () => {
    terminateHistoryWorker(instance);
  });
  worker.on("exit", () => {
    terminateHistoryWorker(instance);
  });
  activeHistoryWorker = instance;
  return instance;
}

function dispatchHistoryWorkerRequest(
  state: AntigravityStateLocation,
  sessionId: string,
  mode: AcpPromptHistoryReadMode | undefined,
  timeoutMs: number,
  onResult: (snapshot: AcpPromptHistorySnapshot) => void,
): () => void {
  let instance: HistoryWorkerInstance;
  try {
    instance = ensureHistoryWorker();
  } catch {
    onResult({ kind: "unreadable" });
    return () => {};
  }
  const id = nextHistoryRequestId++;
  let settled = false;
  const finish = (snapshot: AcpPromptHistorySnapshot) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    instance.pending.delete(id);
    if (instance.pending.size === 0 && !instance.terminated) {
      instance.worker.unref();
    }
    onResult(snapshot);
  };
  // @effect-diagnostics-next-line globalTimers:off -- worker read timeout runs on real wall-clock time, not TestClock.
  const timer = setTimeout(() => {
    if (settled) return;
    terminateHistoryWorker(instance);
  }, timeoutMs);
  timer.unref?.();
  instance.pending.set(id, { finish });
  instance.worker.ref();
  try {
    const message = {
      id,
      root: state.root,
      appFolder: state.appFolder,
      sessionId,
      mode,
    };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
    instance.worker.postMessage(message);
  } catch {
    terminateHistoryWorker(instance);
  }
  return () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    instance.pending.delete(id);
    if (instance.pending.size === 0 && !instance.terminated) {
      instance.worker.unref();
    }
  };
}

export function readAntigravityPromptHistoryEpoch(
  state: AntigravityStateLocation,
  sessionId: string,
  mode?: AcpPromptHistoryReadMode,
  options?: { readonly timeoutMs?: number },
): Effect.Effect<AcpPromptHistorySnapshot> {
  if (!NATIVE_SESSION_ID.test(sessionId)) {
    return Effect.succeed({ kind: "unreadable" });
  }
  const timeoutMs = options?.timeoutMs ?? HISTORY_READ_TIMEOUT_MS;
  return Effect.callback<AcpPromptHistorySnapshot>((resume) => {
    const cancel = dispatchHistoryWorkerRequest(state, sessionId, mode, timeoutMs, (snapshot) => {
      resume(Effect.succeed(snapshot));
    });
    return Effect.sync(cancel);
  });
}
