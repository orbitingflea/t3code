import * as NodeBuffer from "node:buffer";

import { transcriptWasm } from "./transcriptWasm.generated.ts";

/**
 * What a running turn's agent has read of the messages that the turn took in, for an agent that
 * reads them only when a model step begins and reports no reads. The rules and their proofs are in
 * `../rattle/transcript`.
 */
export interface TranscriptOrder {
  /** Tells whether a step runs before the first report. Without it, one does. */
  readonly start: (running: boolean) => void;
  /** A message was sent. Returns whether a step runs that began without it. */
  readonly sent: () => boolean;
  /**
   * A message that counts as read did not reach the agent and was sent again. Returns its new
   * ticket.
   */
  readonly resent: () => bigint;
  /** The ticket of the message that was sent last. */
  readonly last: () => bigint;
  /** The last step announced a tool call. */
  readonly called: () => void;
  /** The tools are done, or the agent goes on for another reason. */
  readonly began: () => void;
  /** The running step wrote something. Returns whether that made messages read. */
  readonly wrote: () => boolean;
  /** The running step ended. Returns whether that made messages read. */
  readonly ended: () => boolean;
  readonly isRead: (ticket: bigint) => boolean;
  readonly unread: () => boolean;
  /** Whether the messages that the last report made read must move below everything else. */
  readonly moves: () => boolean;
  /**
   * Messages that are not read by now count as read, because the prompt is over or they were taken
   * back. Returns whether they must move below everything else, because an earlier one did.
   */
  readonly settled: (promptOver: boolean) => boolean;
  readonly phase: () => "between" | "tools" | "step";
}

type Turn = readonly [
  sent: bigint,
  due: bigint,
  read: bigint,
  buried: bigint,
  moved: bigint,
  phase: number,
];
type Marked = readonly [...turn: Turn, mark: number];

interface Core {
  readonly start: (running: number) => Turn;
  readonly sent: (...turn: Turn) => Marked;
  readonly resent: (...turn: Turn) => Marked;
  readonly called: (...turn: Turn) => Turn;
  readonly began: (...turn: Turn) => Turn;
  readonly wrote: (...turn: Turn) => Marked;
  readonly ended: (...turn: Turn) => Marked;
  readonly settled: (...turn: [...turn: Turn, over: number]) => Marked;
}

const PHASES = ["between", "tools", "step"] as const;

let core: Core | undefined;

function loadCore(): Core {
  const module = new WebAssembly.Module(NodeBuffer.Buffer.from(transcriptWasm, "base64"));
  return new WebAssembly.Instance(module).exports as unknown as Core;
}

export function createTranscriptOrder(): TranscriptOrder {
  const { start, sent, resent, called, began, wrote, ended, settled } = (core ??= loadCore());
  let turn: Turn | undefined;
  let moves = false;
  const now = () => (turn ??= start(1));
  const last = () => now()[0] - 1n;
  const mark = ([sentTickets, due, read, buried, moved, phase, marked]: Marked) => {
    turn = [sentTickets, due, read, buried, moved, phase];
    return marked !== 0;
  };
  const reads = (report: Core["wrote"]) => {
    const [, , before] = now();
    moves = mark(report(...now()));
    return before < now()[2];
  };
  return {
    start: (running) => {
      turn ??= start(running ? 1 : 0);
    },
    sent: () => mark(sent(...now())),
    resent: () => {
      mark(resent(...now()));
      return last();
    },
    last,
    called: () => {
      turn = called(...now());
    },
    began: () => {
      turn = began(...now());
    },
    wrote: () => reads(wrote),
    ended: () => reads(ended),
    isRead: (ticket) => ticket < now()[2],
    unread: () => now()[2] < now()[0],
    moves: () => moves,
    settled: (promptOver) => mark(settled(...now(), promptOver ? 1 : 0)),
    phase: () => PHASES[now()[5]]!,
  };
}
