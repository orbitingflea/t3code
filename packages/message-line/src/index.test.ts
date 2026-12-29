import { expect, it } from "@effect/vitest";

import {
  awaitsReceipt,
  type Line,
  type LineEvent,
  type LineReply,
  nextTurnMessages,
  runEndReturns,
  settleSteer,
  type SteerAnswer,
  type SteeredTurn,
  step,
} from "./index.ts";

type Place = "handed" | "flight" | "now" | "later";
type Row = readonly [id: string, place: Place];

const rowsOf = (line: Line): ReadonlyArray<Row> => [
  ...line.handed.map((id): Row => [id, "handed"]),
  ...(line.flight === null ? [] : [[line.flight, "flight"] as Row]),
  ...line.now.map((id): Row => [id, "now"]),
  ...line.later.map((id): Row => [id, "later"]),
];
const lineOf = (rows: ReadonlyArray<Row>): Line => {
  const at = (place: Place) => rows.filter((row) => row[1] === place).map((row) => row[0]);
  return {
    handed: at("handed"),
    flight: at("flight")[0] ?? null,
    now: at("now"),
    later: at("later"),
  };
};

/** The rules once more, over one list of rows. The proofs cannot see the text or the compiler. */
function expected(line: Line, event: LineEvent): { line: Line; reply: LineReply } {
  const rows = rowsOf(line);
  const same = (type: "ignored" | "wait") => ({ line, reply: { type } });
  const change = (next: ReadonlyArray<Row>, reply: LineReply = { type: "done" }) => ({
    line: lineOf(next),
    reply,
  });
  const put = (from: Row, place: Place) =>
    rows.map((row): Row => (row === from ? [row[0], place] : row));
  const back = (from: ReadonlyArray<Row>) =>
    from.map(([id, place]): Row => [id, place === "later" ? place : "now"]);
  const [head] = rows;
  const flying = line.flight !== null;
  switch (event.type) {
    case "send-now":
    case "send-later": {
      const place = event.type === "send-now" ? "now" : "later";
      return change([...rows, [event.id, place]], { type: "sent", id: event.id });
    }
    case "steer": {
      const first = rows.find((row) => row[1] === "now");
      if (flying || first === undefined) return same("wait");
      return change(put(first, "flight"), { type: "steered", id: first[0] });
    }
    case "start":
      if (flying || head === undefined) return same("wait");
      return change(back(rows.slice(1)), { type: "started", id: head[0] });
    case "ended":
      return change(back(rows));
  }
  const index = rows.findIndex((row) => row[0] === event.id);
  const row = rows[index];
  if (row === undefined) return same("ignored");
  const place = row[1];
  const rest = rows.filter((other) => other !== row);
  const waits = place === "now" || place === "later";
  switch (event.type) {
    case "promote":
      return place === "later" ? change([...rest, [event.id, "now"]]) : same("ignored");
    case "remove":
      return waits ? change(rest) : same("ignored");
    case "move": {
      if (!waits) return same("ignored");
      if (event.before === null) return change([...rest, row]);
      const to = rest.findIndex((other) => other[0] === event.before && other[1] === place);
      return to < 0 ? same("ignored") : change(rest.toSpliced(to, 0, row));
    }
    case "accepted":
      return place === "flight" ? change(put(row, "handed")) : same("ignored");
    case "refused":
      return place === "flight" ? change(put(row, "now")) : same("ignored");
    case "read": {
      if (place !== "handed") return same("ignored");
      const ids = rows.slice(0, index + 1).map((other) => other[0]);
      return change(rows.slice(index + 1), { type: "delivered", ids });
    }
  }
}

function* linesOf(size: number): Generator<Line> {
  const ids = Array.from({ length: size }, (_, index) => `message-${index}`);
  for (let handed = 0; handed <= size; handed += 1) {
    for (const flight of handed < size ? [0, 1] : [0]) {
      for (let now = handed + flight; now <= size; now += 1) {
        yield {
          handed: ids.slice(0, handed),
          flight: flight === 1 ? ids[handed]! : null,
          now: ids.slice(handed + flight, now),
          later: ids.slice(now),
        };
      }
    }
  }
}

function* eventsOf(line: Line): Generator<LineEvent> {
  for (const type of ["steer", "start", "ended"] as const) yield { type };
  for (const type of ["send-now", "send-later"] as const) yield { type, id: "new" };
  const ids = [...rowsOf(line).map((row) => row[0]), "unknown"];
  for (const id of ids) {
    for (const type of ["promote", "remove", "accepted", "refused", "read"] as const) {
      yield { type, id };
    }
    for (const before of [null, ...ids]) yield { type: "move", id, before };
  }
}

it("answers every event on every line of up to four messages as the rules say", () => {
  for (let size = 0; size <= 4; size += 1) {
    for (const line of linesOf(size)) {
      for (const event of eventsOf(line)) {
        expect(step(line, event), JSON.stringify({ line, event })).toEqual(expected(line, event));
      }
    }
  }
});

it("refuses a message that is in the line twice", () => {
  const line: Line = { handed: ["a"], flight: null, now: ["a"], later: [] };
  expect(() => step(line, { type: "steer" })).toThrow("twice");
});

it("moves the selected messages and every other whole message that needs its own turn", () => {
  const ids = ["a", "b", "c"];
  const subsets = ids.reduce<Array<Array<string>>>(
    (sets, id) => sets.flatMap((set) => [set, [...set, id]]),
    [[]],
  );
  // Each waiting part names the first part of its message, which can be missing from the waiting ones.
  const firsts = [
    ["a", "b", "c"],
    ["a", "a", "c"],
    ["paused", "b", "b"],
    ["paused", "paused", "paused"],
  ];
  for (const first of firsts) {
    const waiting = ids.map((id, index) => ({ id, message: first[index]! }));
    for (const selected of [...subsets, ["b", "elsewhere"]]) {
      for (const own of [...subsets, ["paused"]].map((set) => new Set(set))) {
        const others = waiting.filter(
          (part) => own.has(part.message) && !selected.includes(part.id),
        );
        expect(nextTurnMessages(selected, waiting, own)).toEqual([
          ...selected,
          ...others.map((part) => part.id),
        ]);
      }
    }
  }
});

it("lets one place send an unread message again", () => {
  for (const reports of [false, true]) expect(awaitsReceipt(reports)).toBe(reports);
  for (const delegatedResult of [false, true]) {
    for (const unread of [false, true]) {
      expect(runEndReturns({ delegatedResult, unread })).toBe(unread && !delegatedResult);
    }
  }
});

it("settles a message for every answer of a running, paused or ended turn", () => {
  const settled = (answer: SteerAnswer, turn: SteeredTurn, late = false) =>
    settleSteer({ unread: true, answer, turn, late });
  const turns = ["running", "paused", "over"] as const;
  expect(turns.map((turn) => settled("took", turn))).toEqual(["taken", "taken", "taken"]);
  expect(turns.map((turn) => settled("declined", turn))).toEqual([
    "worker-returns",
    "worker-returns",
    "run-end-returns",
  ]);
  expect(turns.map((turn) => settled("failed", turn))).toEqual([
    "retry",
    "worker-returns",
    "run-end-returns",
  ]);
  expect(turns.map((turn) => settled("silent", turn))).toEqual(["wait", "wait", "wait"]);
  expect(turns.map((turn) => settled("silent", turn, true))).toEqual([
    "wait",
    "wait",
    "run-end-returns",
  ]);
  expect(settleSteer({ unread: false, answer: "silent", turn: "over", late: true })).toBe("taken");
});
