import * as NodeBuffer from "node:buffer";

import { graphWasm } from "./graphWasm.generated.ts";
import { seqWasm } from "./seqWasm.generated.ts";

const NONE = "-";
const MAX_SAFE_SEQ = BigInt(Number.MAX_SAFE_INTEGER);

interface SeqCore {
  readonly card_effective_seq: (seq: bigint, hasUpdated: number, updatedSeq: bigint) => bigint;
  readonly sequence_floor: (storedSeq: bigint, maxCardSeq: bigint) => bigint;
  readonly advance_sequence: (
    storedSeq: bigint,
    maxCardSeq: bigint,
  ) => readonly [next: bigint, ok: number];
  readonly merge_stored_sequence: (existingStored: bigint, writtenSeq: bigint) => bigint;
  readonly is_after_seq: (
    seq: bigint,
    hasUpdated: number,
    updatedSeq: bigint,
    afterSeq: bigint,
  ) => number;
}

let seqCore: SeqCore | undefined;
let compiledGraph: WebAssembly.Module | undefined;

function loadSeqCore(): SeqCore {
  const module = new WebAssembly.Module(NodeBuffer.Buffer.from(seqWasm, "base64"));
  return new WebAssembly.Instance(module).exports as unknown as SeqCore;
}

const seq = () => (seqCore ??= loadSeqCore());

function toNonNegBigInt(value: number | null | undefined): bigint {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0n;
  return BigInt(Math.trunc(value));
}

/** Effective sequence of one card: `updatedSeq` when above `seq`, otherwise `seq`. */
export function cardEffectiveSeq(seqValue: number, updatedSeq: number | null | undefined): number {
  const hasUpdated = updatedSeq !== null && updatedSeq !== undefined;
  return Number(
    seq().card_effective_seq(
      toNonNegBigInt(seqValue),
      hasUpdated ? 1 : 0,
      toNonNegBigInt(updatedSeq),
    ),
  );
}

/** Effective thread sequence floor across both the stored sequence row and all cards. */
export function sequenceFloor(storedSeq: number | null | undefined, maxCardSeq: number): number {
  return Number(seq().sequence_floor(toNonNegBigInt(storedSeq), toNonNegBigInt(maxCardSeq)));
}

/** Allocates the next strictly greater sequence above both the stored row and all cards. */
export function advanceSequence(storedSeq: number | null | undefined, maxCardSeq: number): number {
  if (
    (storedSeq !== null && storedSeq !== undefined && storedSeq >= Number.MAX_SAFE_INTEGER) ||
    maxCardSeq >= Number.MAX_SAFE_INTEGER
  ) {
    throw new Error("Tree Chat sequence counter exceeded Number.MAX_SAFE_INTEGER.");
  }
  const [next, ok] = seq().advance_sequence(toNonNegBigInt(storedSeq), toNonNegBigInt(maxCardSeq));
  if (ok === 0 || next < 0n || next > MAX_SAFE_SEQ) {
    throw new Error("Tree Chat sequence counter exceeded Number.MAX_SAFE_INTEGER.");
  }
  return Number(next);
}

/** Merges a written sequence into an existing stored sequence row without moving backward. */
export function mergeStoredSequence(
  existingStored: number | null | undefined,
  writtenSeq: number,
): number {
  return Number(
    seq().merge_stored_sequence(toNonNegBigInt(existingStored), toNonNegBigInt(writtenSeq)),
  );
}

/** Whether a card changed strictly after `afterSeq`. */
export function isAfterSeq(
  seqValue: number,
  updatedSeq: number | null | undefined,
  afterSeq: number,
): boolean {
  const hasUpdated = updatedSeq !== null && updatedSeq !== undefined;
  return (
    seq().is_after_seq(
      toNonNegBigInt(seqValue),
      hasUpdated ? 1 : 0,
      toNonNegBigInt(updatedSeq),
      toNonNegBigInt(afterSeq),
    ) !== 0
  );
}

function runGraph(text: string): string {
  compiledGraph ??= new WebAssembly.Module(NodeBuffer.Buffer.from(graphWasm, "base64"));
  const input = new TextEncoder().encode(text);
  const written: Array<Uint8Array> = [];
  const complaints: Array<Uint8Array> = [];
  let at = 0;
  const memory = () => instance.exports.memory as WebAssembly.Memory;
  const bytes = (pointer: bigint, size: bigint) =>
    new Uint8Array(memory().buffer, Number(BigInt.asUintN(32, pointer)), Number(size));
  const instance: WebAssembly.Instance = new WebAssembly.Instance(compiledGraph, {
    rattle: {
      abort(kind: number) {
        const detail = NodeBuffer.Buffer.concat(complaints).toString().trim();
        throw new Error(
          detail.length > 0
            ? `Tree Chat graph core aborted (${kind}): ${detail}`
            : `Tree Chat graph core aborted: ${kind}`,
        );
      },
      report(pointer: bigint, size: bigint) {
        complaints.push(bytes(pointer, size).slice());
        return size;
      },
      read(file: bigint, pointer: bigint, size: bigint) {
        if (file !== 0n) return -9n;
        const part = input.subarray(at, at + Number(size));
        bytes(pointer, BigInt(part.length)).set(part);
        at += part.length;
        return BigInt(part.length);
      },
      write(file: bigint, pointer: bigint, size: bigint) {
        if (file !== 1n && file !== 2n) return -9n;
        (file === 1n ? written : complaints).push(bytes(pointer, size).slice());
        return size;
      },
      wait() {},
    },
  });
  const status = (instance.exports.main as () => number)();
  if ((status & 0xff) !== 0) {
    throw new Error(
      `Tree Chat graph core failed: ${NodeBuffer.Buffer.concat(complaints).toString()}`,
    );
  }
  return NodeBuffer.Buffer.concat(written).toString().trimEnd();
}

export interface GraphNodeInput<Id extends string = string> {
  readonly id: Id;
  readonly parents: ReadonlyArray<Id>;
  readonly editedFromId?: Id | null | undefined;
  readonly seq?: number | undefined;
  readonly consolidatedById?: Id | null | undefined;
  readonly consolidatedFromIds?: ReadonlyArray<Id> | undefined;
}

export interface RewiredNodeUpdate<Id extends string = string> {
  readonly id: Id;
  readonly parents: ReadonlyArray<Id>;
  readonly editedFromId: Id | null;
}

export interface FullNodeUpdate<Id extends string = string> extends RewiredNodeUpdate<Id> {
  readonly consolidatedById: Id | null;
  readonly consolidatedFromIds: ReadonlyArray<Id>;
}

export type EditParentsError<Id extends string = string> =
  | { readonly code: "conflict" }
  | { readonly code: "overlap" | "self" | "missing" | "cycle"; readonly id: Id };

export type EditParentsResult<Id extends string = string> =
  | { readonly ok: true; readonly value: ReadonlyArray<Id> }
  | { readonly ok: false; readonly error: EditParentsError<Id> };

export type DeletePlanError<Id extends string = string> =
  | { readonly code: "empty" }
  | { readonly code: "missing"; readonly id: Id };

export type DeletePlanResult<Id extends string = string> =
  | {
      readonly ok: true;
      readonly value: {
        readonly deletedIds: ReadonlyArray<Id>;
        readonly rewiredNodes: ReadonlyArray<RewiredNodeUpdate<Id>>;
        readonly updatedNodes: ReadonlyArray<FullNodeUpdate<Id>>;
      };
    }
  | { readonly ok: false; readonly error: DeletePlanError<Id> };

export type ConsolidatePlanResult<Id extends string = string> =
  | {
      readonly ok: true;
      readonly value: {
        readonly summaryParents: ReadonlyArray<Id>;
        readonly hiddenIds: ReadonlyArray<Id>;
      };
    }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: "not_found" | "already_consolidated" | "no_exclusive_descendants";
      };
    };

export type ExpandPlanResult<Id extends string = string> =
  | {
      readonly ok: true;
      readonly value: {
        readonly restoredIds: ReadonlyArray<Id>;
        readonly updatedNodes: ReadonlyArray<FullNodeUpdate<Id>>;
      };
    }
  | {
      readonly ok: false;
      readonly error:
        | { readonly code: "not_found" | "not_consolidated" }
        | { readonly code: "nested"; readonly outerId: Id };
    };

function makeIdTable<Id extends string>(nodes: ReadonlyArray<Pick<GraphNodeInput<Id>, "id">>) {
  const ids: Array<Id> = nodes.map((node) => node.id);
  const indexById = new Map<Id, number>();
  for (let i = 0; i < ids.length; i += 1) {
    indexById.set(ids[i]!, i);
  }
  const indexOf = (id: Id): number => {
    const existing = indexById.get(id);
    if (existing !== undefined) return existing;
    const next = ids.length;
    ids.push(id);
    indexById.set(id, next);
    return next;
  };
  const decodeId = (token: string): Id => {
    const id = ids[Number(token)];
    if (id === undefined) throw new Error(`Tree Chat graph core returned unknown index: ${token}`);
    return id;
  };
  const decodeOptId = (token: string): Id | null => (token === NONE ? null : decodeId(token));
  const decodeIdList = (token: string): Array<Id> =>
    token === NONE ? [] : token.split(",").map(decodeId);
  return { n: nodes.length, indexOf, decodeId, decodeOptId, decodeIdList };
}

const encodeList = (values: ReadonlyArray<number>): string =>
  values.length === 0 ? NONE : values.join(",");

const encodeOptList = (values: ReadonlyArray<number | null>): string =>
  values.length === 0 ? NONE : values.map((v) => (v === null ? NONE : String(v))).join(",");

const encodeListOfLists = (lists: ReadonlyArray<ReadonlyArray<number>>): string =>
  lists.length === 0 ? NONE : lists.map(encodeList).join(";");

function sortBySeq<T extends Pick<GraphNodeInput<string>, "seq">>(
  nodes: ReadonlyArray<T>,
): ReadonlyArray<T> {
  if (nodes.every((node) => node.seq === undefined)) return nodes;
  return [...nodes].toSorted((left, right) => (left.seq ?? 0) - (right.seq ?? 0));
}

function decodeNodeUpdates<Id extends string>(
  token: string,
  table: ReturnType<typeof makeIdTable<Id>>,
): {
  readonly rewiredNodes: Array<RewiredNodeUpdate<Id>>;
  readonly updatedNodes: Array<FullNodeUpdate<Id>>;
} {
  const rewiredNodes: Array<RewiredNodeUpdate<Id>> = [];
  const updatedNodes: Array<FullNodeUpdate<Id>> = [];
  if (token === NONE) return { rewiredNodes, updatedNodes };
  for (const entry of token.split(";")) {
    const parts = entry.split(":");
    if (parts.length !== 6) {
      throw new Error(`Tree Chat graph core returned malformed update: ${entry}`);
    }
    const id = table.decodeId(parts[0]!);
    const isRewired = parts[1] === "1";
    const parents = table.decodeIdList(parts[2]!);
    const editedFromId = table.decodeOptId(parts[3]!);
    const consolidatedById = table.decodeOptId(parts[4]!);
    const consolidatedFromIds = table.decodeIdList(parts[5]!);
    if (isRewired) {
      rewiredNodes.push({ id, parents, editedFromId });
    }
    updatedNodes.push({ id, parents, editedFromId, consolidatedById, consolidatedFromIds });
  }
  return { rewiredNodes, updatedNodes };
}

/** Validates and resolves edited parent links against both raw and visible summary DAGs. */
export function resolveEditedParentsCore<Id extends string>(input: {
  readonly nodeId: Id;
  readonly existingParents: ReadonlyArray<Id>;
  readonly nodes: ReadonlyArray<Pick<GraphNodeInput<Id>, "id" | "parents" | "consolidatedById">>;
  readonly parentIds?: ReadonlyArray<Id> | undefined;
  readonly addParentIds?: ReadonlyArray<Id> | undefined;
  readonly removeParentIds?: ReadonlyArray<Id> | undefined;
}): EditParentsResult<Id> {
  const table = makeIdTable(input.nodes);
  const nodeIdx = table.indexOf(input.nodeId);
  const replaceIdx = (input.parentIds ?? []).map(table.indexOf);
  const addIdx = (input.addParentIds ?? []).map(table.indexOf);
  const removeIdx = (input.removeParentIds ?? []).map(table.indexOf);
  const existingIdx = input.existingParents.map(table.indexOf);
  const edges: Array<string> = [];
  for (let u = 0; u < input.nodes.length; u += 1) {
    for (const parentId of input.nodes[u]!.parents) {
      const pIdx = table.indexOf(parentId);
      if (pIdx < table.n) {
        edges.push(`${pIdx}:${u}`);
      }
    }
  }
  const consBy = input.nodes.map((node) => {
    const c = node.consolidatedById ?? null;
    if (c === null) return null;
    const idx = table.indexOf(c);
    return idx < table.n ? idx : null;
  });

  const line = [
    "edit",
    String(table.n),
    String(nodeIdx),
    input.parentIds !== undefined ? "1" : "0",
    input.addParentIds !== undefined ? "1" : "0",
    input.removeParentIds !== undefined ? "1" : "0",
    encodeList(replaceIdx),
    encodeList(addIdx),
    encodeList(removeIdx),
    encodeList(existingIdx),
    edges.length === 0 ? NONE : edges.join(","),
    encodeOptList(consBy),
  ].join(" ");

  const parts = runGraph(`${line}\n`).split(" ");
  if (parts[0] === "ok") {
    return { ok: true, value: table.decodeIdList(parts[1] ?? NONE) };
  }
  if (parts[0] === "err") {
    switch (parts[1]) {
      case "conflict":
        return { ok: false, error: { code: "conflict" } };
      case "overlap":
      case "self":
      case "missing":
      case "cycle":
        return { ok: false, error: { code: parts[1], id: table.decodeId(parts[2]!) } };
    }
  }
  throw new Error(`Unexpected Tree Chat graph edit response: ${parts.join(" ")}`);
}

/** Plans deletion (splice or cascade) with surviving-only raw and visible DAG cycle checks. */
export function planDeletionCore<Id extends string>(input: {
  readonly targetIds: ReadonlyArray<Id>;
  readonly cascade: boolean;
  readonly nodes: ReadonlyArray<GraphNodeInput<Id>>;
}): DeletePlanResult<Id> {
  const sorted = sortBySeq(input.nodes);
  const table = makeIdTable(sorted);
  const targets = input.targetIds.map(table.indexOf);
  const parentsPerNode = sorted.map((node) => node.parents.map(table.indexOf));
  const editedFrom = sorted.map((node) =>
    node.editedFromId === null || node.editedFromId === undefined
      ? null
      : table.indexOf(node.editedFromId),
  );
  const consBy = sorted.map((node) =>
    node.consolidatedById === null || node.consolidatedById === undefined
      ? null
      : table.indexOf(node.consolidatedById),
  );
  const consFrom = sorted.map((node) => (node.consolidatedFromIds ?? []).map(table.indexOf));

  const line = [
    "delete",
    String(table.n),
    input.cascade ? "1" : "0",
    encodeList(targets),
    encodeListOfLists(parentsPerNode),
    encodeOptList(editedFrom),
    encodeOptList(consBy),
    encodeListOfLists(consFrom),
  ].join(" ");

  const parts = runGraph(`${line}\n`).split(" ");
  if (parts[0] === "ok") {
    const deletedIds = table.decodeIdList(parts[1] ?? NONE);
    const { rewiredNodes, updatedNodes } = decodeNodeUpdates(parts[2] ?? NONE, table);
    return { ok: true, value: { deletedIds, rewiredNodes, updatedNodes } };
  }
  if (parts[0] === "err") {
    if (parts[1] === "empty") return { ok: false, error: { code: "empty" } };
    if (parts[1] === "missing") {
      return { ok: false, error: { code: "missing", id: table.decodeId(parts[2]!) } };
    }
  }
  throw new Error(`Unexpected Tree Chat graph delete response: ${parts.join(" ")}`);
}

/** Plans subtree consolidation over the visible projected DAG. */
export function planConsolidationCore<Id extends string>(input: {
  readonly rootNodeId: Id;
  readonly nodes: ReadonlyArray<
    Pick<GraphNodeInput<Id>, "id" | "parents" | "seq" | "consolidatedById">
  >;
}): ConsolidatePlanResult<Id> {
  const sorted = sortBySeq(input.nodes);
  const table = makeIdTable(sorted);
  const rootIdx = table.indexOf(input.rootNodeId);
  const parentsPerNode = sorted.map((node) => node.parents.map(table.indexOf));
  const consBy = sorted.map((node) =>
    node.consolidatedById === null || node.consolidatedById === undefined
      ? null
      : table.indexOf(node.consolidatedById),
  );

  const line = [
    "consolidate",
    String(table.n),
    String(rootIdx),
    encodeListOfLists(parentsPerNode),
    encodeOptList(consBy),
  ].join(" ");

  const parts = runGraph(`${line}\n`).split(" ");
  if (parts[0] === "ok") {
    return {
      ok: true,
      value: {
        summaryParents: table.decodeIdList(parts[1] ?? NONE),
        hiddenIds: table.decodeIdList(parts[2] ?? NONE),
      },
    };
  }
  if (parts[0] === "err") {
    if (
      parts[1] === "not_found" ||
      parts[1] === "already_consolidated" ||
      parts[1] === "no_exclusive_descendants"
    ) {
      return { ok: false, error: { code: parts[1] } };
    }
  }
  throw new Error(`Unexpected Tree Chat graph consolidate response: ${parts.join(" ")}`);
}

/** Plans expanding a consolidated summary card, restoring hidden originals safely without cycles. */
export function planExpansionCore<Id extends string>(input: {
  readonly nodeId: Id;
  readonly nodes: ReadonlyArray<GraphNodeInput<Id>>;
}): ExpandPlanResult<Id> {
  const sorted = sortBySeq(input.nodes);
  const table = makeIdTable(sorted);
  const targetIdx = table.indexOf(input.nodeId);
  const parentsPerNode = sorted.map((node) => node.parents.map(table.indexOf));
  const editedFrom = sorted.map((node) =>
    node.editedFromId === null || node.editedFromId === undefined
      ? null
      : table.indexOf(node.editedFromId),
  );
  const consBy = sorted.map((node) =>
    node.consolidatedById === null || node.consolidatedById === undefined
      ? null
      : table.indexOf(node.consolidatedById),
  );
  const consFrom = sorted.map((node) => (node.consolidatedFromIds ?? []).map(table.indexOf));

  const line = [
    "expand",
    String(table.n),
    String(targetIdx),
    encodeListOfLists(parentsPerNode),
    encodeOptList(editedFrom),
    encodeOptList(consBy),
    encodeListOfLists(consFrom),
  ].join(" ");

  const parts = runGraph(`${line}\n`).split(" ");
  if (parts[0] === "ok") {
    const restoredIds = table.decodeIdList(parts[1] ?? NONE);
    const { updatedNodes } = decodeNodeUpdates(parts[2] ?? NONE, table);
    return { ok: true, value: { restoredIds, updatedNodes } };
  }
  if (parts[0] === "err") {
    if (parts[1] === "not_found" || parts[1] === "not_consolidated") {
      return { ok: false, error: { code: parts[1] } };
    }
    if (parts[1] === "nested") {
      return { ok: false, error: { code: "nested", outerId: table.decodeId(parts[2]!) } };
    }
  }
  throw new Error(`Unexpected Tree Chat graph expand response: ${parts.join(" ")}`);
}
