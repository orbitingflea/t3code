import * as NodeBuffer from "node:buffer";

import { voiceWasm } from "./voiceWasm.generated.ts";

const STATUSES = ["missing", "pending", "completed", "failed"] as const;
const VERDICTS = ["ready", "fails", "waits"] as const;
const OUTCOMES = ["answered", "unanswered", "dropped", "other"] as const;

/**
 * A voice recording. While it is pending, `at` names the attempt to transcribe it. The rules in
 * this package and their proofs are in `../rattle/voice`.
 */
export interface Clip {
  readonly status: (typeof STATUSES)[number];
  /** Epoch milliseconds. */
  readonly at: number;
}

export interface EarlierRun {
  /** `dropped` is a run cancelled after the provider dropped its last prompt. */
  readonly outcome: (typeof OUTCOMES)[number];
  /** Its message is a slash command, which carries no earlier messages. */
  readonly command: boolean;
  /** Its last attempt ran in the provider session of the new run. */
  readonly here: boolean;
  /** A handoff that the new run delivers covers it. */
  readonly covered: boolean;
  /** The new run's session accepted one of its prompts. */
  readonly took: boolean;
  /** Its last prompt was accepted. */
  readonly tookLast: boolean;
}

type WasmClip = readonly [status: number, at: bigint];
type WasmRun = readonly [
  outcome: number,
  command: number,
  here: number,
  covered: number,
  took: number,
  tookLast: number,
];

interface Core {
  readonly transcribed: (...args: [...WasmClip, now: bigint]) => WasmClip;
  readonly failed: (...args: [...WasmClip, attempt: bigint, now: bigint]) => WasmClip;
  readonly retried: (...args: [...WasmClip, now: bigint]) => WasmClip;
  readonly verdict: (...args: [...WasmClip, from: bigint]) => number;
  readonly both: (a: number, b: number) => number;
  readonly in_session: (...run: WasmRun) => number;
  readonly in_handoff: (...run: WasmRun) => number;
  readonly look: (on: number, part: number) => readonly [on: number, owed: number];
}

let instance: Core | undefined;

function loadCore(): Core {
  const module = new WebAssembly.Module(NodeBuffer.Buffer.from(voiceWasm, "base64"));
  return new WebAssembly.Instance(module).exports as unknown as Core;
}

const core = () => (instance ??= loadCore());

const toWasm = ({ status, at }: Clip): WasmClip => [STATUSES.indexOf(status), BigInt(at)];
const fromWasm = ([status, at]: WasmClip): Clip => ({
  status: STATUSES[status]!,
  at: Number(at),
});

export const clipTranscribed = (clip: Clip, now: number): Clip =>
  fromWasm(core().transcribed(...toWasm(clip), BigInt(now)));

/** `attempt` failed, or nobody waits for it any more. A newer attempt goes on. */
export const clipFailed = (clip: Clip, attempt: number, now: number): Clip =>
  fromWasm(core().failed(...toWasm(clip), BigInt(attempt), BigInt(now)));

/** Starts a new attempt, unless there is nothing left to transcribe. */
export const clipRetried = (clip: Clip, now: number): Clip =>
  fromWasm(core().retried(...toWasm(clip), BigInt(now)));

/**
 * What a turn that needs these recordings does. Its start has waited for the attempts before
 * `from` in vain.
 */
export function startVerdict(
  clips: ReadonlyArray<{ readonly clip: Clip; readonly from: number }>,
): (typeof VERDICTS)[number] {
  const { verdict, both } = core();
  const joined = clips.reduce(
    (all, { clip, from }) => both(all, verdict(...toWasm(clip), BigInt(from))),
    VERDICTS.indexOf("ready"),
  );
  return VERDICTS[joined]!;
}

/**
 * The runs whose messages a new run sends again: those that its own session missed, or those that
 * a handoff brings from other sessions.
 */
export function unsentRuns<Run extends EarlierRun>(
  newestFirst: ReadonlyArray<Run>,
  way: "session" | "handoff",
): ReadonlyArray<Run> {
  const { in_session, in_handoff, look } = core();
  const part = way === "session" ? in_session : in_handoff;
  let on = 1;
  return newestFirst.filter((run) => {
    const [goesOn, owed] = look(
      on,
      part(
        OUTCOMES.indexOf(run.outcome),
        Number(run.command),
        Number(run.here),
        Number(run.covered),
        Number(run.took),
        Number(run.tookLast),
      ),
    );
    on = goesOn;
    return owed !== 0;
  });
}
