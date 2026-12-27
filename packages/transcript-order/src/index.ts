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
  /**
   * A message goes to the agent now. `late` says that something may stand below it already, because
   * it got its place before. Returns whether a step runs that began without it.
   */
  readonly sent: (late: boolean) => boolean;
  /** The ticket of the message that was sent last. */
  readonly last: () => bigint;
  /**
   * Some messages never reached the agent or were taken back. Takes those that still wait, in ticket
   * order, and returns their new tickets. `misplaced` says that something may stand below the
   * message that came after it. The running step keeps those it began with. If it began with none of
   * them, they count as sent just now, so the first can be the one that began it.
   */
  readonly recount: (
    waiting: ReadonlyArray<{ readonly ticket: bigint; readonly misplaced: boolean }>,
  ) => ReadonlyArray<bigint>;
  /** The last step announced a tool call. */
  readonly called: () => void;
  /** The tools are done, or the agent goes on for another reason. */
  readonly began: () => void;
  /**
   * The running step wrote something. Returns whether that made messages read. Those leave their
   * places and go below everything else, in ticket order.
   */
  readonly wrote: () => boolean;
  /** The running step ended. Reads messages as `wrote` does. */
  readonly ended: () => boolean;
  readonly isRead: (ticket: bigint) => boolean;
  readonly unread: () => boolean;
  /**
   * Messages that are not read by now count as read, because the prompt is over or they were taken
   * back. Returns whether they must go below everything else, in ticket order, because one of them
   * may not stand where it was sent.
   */
  readonly settled: (promptOver: boolean) => boolean;
  readonly phase: () => "between" | "tools" | "step";
}

type Turn = readonly [sent: bigint, due: bigint, read: bigint, moved: bigint, phase: number];
type Marked = readonly [...turn: Turn, mark: number];

interface Core {
  readonly start: (running: number) => Turn;
  readonly sent: (...turn: [...turn: Turn, late: number]) => Marked;
  readonly called: (...turn: Turn) => Turn;
  readonly began: (...turn: Turn) => Turn;
  readonly wrote: (...turn: Turn) => Turn;
  readonly ended: (...turn: Turn) => Turn;
  readonly settled: (...turn: [...turn: Turn, over: number]) => Marked;
}

const PHASES = ["between", "tools", "step"] as const;

let core: Core | undefined;

function loadCore(): Core {
  const module = new WebAssembly.Module(NodeBuffer.Buffer.from(transcriptWasm, "base64"));
  return new WebAssembly.Instance(module).exports as unknown as Core;
}

export function createTranscriptOrder(): TranscriptOrder {
  const { start, sent, called, began, wrote, ended, settled } = (core ??= loadCore());
  let turn: Turn | undefined;
  const now = () => (turn ??= start(1));
  const mark = ([sentTickets, due, read, moved, phase, marked]: Marked) => {
    turn = [sentTickets, due, read, moved, phase];
    return marked !== 0;
  };
  const reads = (report: Core["wrote"]) => {
    const [, , before] = now();
    turn = report(...now());
    return before < turn[2];
  };
  return {
    start: (running) => {
      turn ??= start(running ? 1 : 0);
    },
    sent: (late) => mark(sent(...now(), late ? 1 : 0)),
    last: () => now()[0] - 1n,
    recount: (waiting) => {
      const [, due, , , phase] = now();
      const begun = waiting.filter(({ ticket }) => ticket < due).length;
      const usesTools = PHASES[phase] === "tools";
      mark(settled(...now(), 0));
      // What is sent while tools run is what the next step begins with.
      if (begun > 0) turn = called(...now());
      return waiting.map(({ misplaced }, index) => {
        mark(sent(...now(), misplaced ? 1 : 0));
        const ticket = now()[0] - 1n;
        if (index + 1 === begun && !usesTools) turn = began(...now());
        return ticket;
      });
    },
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
    settled: (promptOver) => mark(settled(...now(), promptOver ? 1 : 0)),
    phase: () => PHASES[now()[4]]!,
  };
}
