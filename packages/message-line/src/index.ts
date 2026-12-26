import * as NodeBuffer from "node:buffer";

import { lineWasm } from "./lineWasm.generated.ts";

/**
 * The one line in which a thread's messages wait for its agent. The whole order is `handed`, then
 * `flight`, then `now`, then `later`. The rules and their proofs are in `../rattle/line`.
 */
export interface Line {
  /** Accepted by the running turn, and not yet read by the agent. */
  readonly handed: ReadonlyArray<string>;
  /** Given to the running turn, which has not answered yet. */
  readonly flight: string | null;
  /** Waiting for the first chance to reach the agent. */
  readonly now: ReadonlyArray<string>;
  /** Waiting for a turn of their own. */
  readonly later: ReadonlyArray<string>;
}

export type LineEvent =
  | { readonly type: "send-now" | "send-later"; readonly id: string }
  | { readonly type: "promote" | "remove"; readonly id: string }
  /** Puts `id` directly before `before`, or last in its part of the line. */
  | { readonly type: "move"; readonly id: string; readonly before: string | null }
  | { readonly type: "steer" | "start" | "ended" }
  | { readonly type: "accepted" | "refused" | "read"; readonly id: string };

export type LineReply =
  | { readonly type: "sent" | "steered" | "started"; readonly id: string }
  | { readonly type: "done" | "ignored" | "wait" }
  | { readonly type: "delivered"; readonly ids: ReadonlyArray<string> };

const NONE = "-";

let compiled: WebAssembly.Module | undefined;

/** Runs the program once, with `text` as its standard input, and returns its standard output. */
function run(text: string): string {
  compiled ??= new WebAssembly.Module(NodeBuffer.Buffer.from(lineWasm, "base64"));
  const input = new TextEncoder().encode(text);
  const written: Array<Uint8Array> = [];
  const complaints: Array<Uint8Array> = [];
  let at = 0;
  const memory = () => instance.exports.memory as WebAssembly.Memory;
  const bytes = (pointer: bigint, size: bigint) =>
    new Uint8Array(memory().buffer, Number(BigInt.asUintN(32, pointer)), Number(size));
  const instance: WebAssembly.Instance = new WebAssembly.Instance(compiled, {
    rattle: {
      abort(kind: number) {
        const detail = NodeBuffer.Buffer.concat(complaints).toString().trim();
        throw new Error(
          detail.length > 0
            ? `The message line aborted (${kind}): ${detail}`
            : `The message line aborted: ${kind}`,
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
    throw new Error(`The message line failed: ${NodeBuffer.Buffer.concat(complaints).toString()}`);
  }
  return NodeBuffer.Buffer.concat(written).toString();
}

/** Applies one event. A message is named by its place in the order while the program runs. */
export function step(
  line: Line,
  event: LineEvent,
): { readonly line: Line; readonly reply: LineReply } {
  const flight = line.flight === null ? [] : [line.flight];
  const ids = [...line.handed, ...flight, ...line.now, ...line.later];
  const tickets = new Map(ids.map((id, ticket) => [id, ticket]));
  if (tickets.size !== ids.length) throw new Error("A message is in the line twice.");
  if (event.type === "send-now" || event.type === "send-later") {
    if (tickets.has(event.id)) throw new Error(`The message is already in the line: ${event.id}`);
    ids.push(event.id);
  }
  // A number that no message has, so that the line ignores an event for an unknown one.
  const ticket = (id: string) => String(tickets.get(id) ?? ids.length);
  const list = (part: ReadonlyArray<string>) => part.map(ticket).join(",") || NONE;
  const words: Array<string> = [
    String(tickets.size),
    list(line.handed),
    list(flight),
    list(line.now),
    list(line.later),
    event.type,
  ];
  if ("id" in event && event.type !== "send-now" && event.type !== "send-later") {
    words.push(ticket(event.id));
  }
  if (event.type === "move") words.push(event.before === null ? NONE : ticket(event.before));

  const answer = run(`${words.join(" ")}\n`)
    .trimEnd()
    .split(" ");
  const named = (text: string | undefined): Array<string> => {
    if (text === undefined || text === NONE) return [];
    return text.split(",").map((part) => {
      const id = ids[Number(part)];
      if (id === undefined) throw new Error(`The message line answered with ${answer.join(" ")}`);
      return id;
    });
  };
  const next: Line = {
    handed: named(answer[1]),
    flight: named(answer[2])[0] ?? null,
    now: named(answer[3]),
    later: named(answer[4]),
  };
  const type = answer[5];
  switch (type) {
    case "sent":
    case "steered":
    case "started": {
      const [id] = named(answer[6]);
      if (id !== undefined) return { line: next, reply: { type, id } };
      break;
    }
    case "done":
    case "ignored":
    case "wait":
      return { line: next, reply: { type } };
    case "delivered":
      return { line: next, reply: { type, ids: named(answer[6]) } };
  }
  throw new Error(`The message line answered with ${answer.join(" ")}`);
}
