import { expect, it } from "@effect/vitest";

import { createTranscriptOrder } from "./index.ts";

const ACTS = [
  "send",
  "send-late",
  "write",
  "end",
  "end-with-call",
  "call",
  "tools-done",
  "send-again",
  "take-back",
] as const;
type Act = (typeof ACTS)[number];
type Doing = "resting" | "thinking" | "owing" | "using";

/** An agent, and a screen that only learns the order's answers. */
function play(acts: ReadonlyArray<Act>, running: boolean) {
  const order = createTranscriptOrder();
  order.start(running);
  let doing: Doing = running ? "thinking" : "resting";
  let transcript: Array<string> = [];
  let sent: Array<string> = [];
  let unseen: Array<string> = [];
  let screen: Array<{ readonly name: string; readonly ticket?: bigint }> = [];
  let shownRead = new Set<string>();
  let misplaced = false;
  const waiting = ({ ticket }: (typeof screen)[number]) =>
    ticket !== undefined && !order.isRead(ticket);

  const step = () => {
    if (doing !== "resting" && doing !== "using") return;
    doing = "thinking";
    transcript.push(...unseen);
    unseen = [];
  };
  const inTicketOrder = (items: typeof screen) =>
    items.toSorted((a, b) => Number(a.ticket! - b.ticket!));
  const moveLast = (items: typeof screen) => {
    screen = [...screen.filter((item) => !items.includes(item)), ...inTicketOrder(items)];
  };
  /** A late message got its place earlier, so it may stand above anything. */
  const place = (name: string, late: boolean) => {
    const item = { name, ticket: order.last() };
    if (late) screen.unshift(item);
    else screen.push(item);
    misplaced ||= late;
  };
  const showReads = (reads: boolean) => {
    const read = screen.filter(
      ({ name, ticket }) => ticket !== undefined && order.isRead(ticket) && !shownRead.has(name),
    );
    expect(read.length > 0).toBe(reads);
    moveLast(read);
    misplaced = screen.some(waiting) && (misplaced || reads);
    shownRead = new Set([...shownRead, ...read.map(({ name }) => name)]);
  };

  for (const [index, act] of acts.entries()) {
    const name = `${act}-${index}`;
    switch (act) {
      case "send":
      case "send-late": {
        const waits = order.sent(act === "send-late");
        unseen.push(name);
        sent.push(name);
        place(name, act === "send-late");
        const nextStepRunsWithout =
          doing === "thinking" || (doing === "resting" && unseen.length > 1);
        if (doing !== "owing") expect(waits).toBe(nextStepRunsWithout);
        if (doing === "resting") step();
        break;
      }
      case "write":
        step();
        if (doing !== "thinking") return undefined;
        transcript.push(name);
        showReads(order.wrote());
        screen.push({ name });
        break;
      case "end":
      case "end-with-call":
        step();
        if (doing !== "thinking") return undefined;
        showReads(order.ended());
        doing = act === "end" ? "resting" : "owing";
        if (doing === "resting" && unseen.length > 0) step();
        break;
      case "call":
        if (doing !== "owing" && doing !== "using") return undefined;
        doing = "using";
        transcript.push(name);
        order.called();
        screen.push({ name });
        break;
      case "tools-done":
        if (doing !== "using") return undefined;
        step();
        order.began();
        break;
      case "send-again": {
        // It counts as read, but the agent never got it.
        const lost = screen.find((item) => shownRead.has(item.name))?.name;
        if (lost === undefined) return undefined;
        if (!screen.some(waiting)) order.settled(false);
        order.sent(true);
        shownRead.delete(lost);
        screen = screen.filter((item) => item.name !== lost);
        place(lost, true);
        transcript = transcript.filter((item) => item !== lost);
        sent = [...sent.filter((item) => item !== lost), lost];
        unseen.push(lost);
        if (doing === "resting") step();
        break;
      }
      case "take-back":
        if (unseen.length === 0 || screen.filter(waiting).length !== unseen.length)
          return undefined;
        sent = sent.filter((item) => !unseen.includes(item));
        screen = screen.filter((item) => !waiting(item));
        unseen = [];
        misplaced = false;
        order.settled(false);
        expect(order.unread()).toBe(false);
        break;
    }
  }
  const unread = screen.filter(waiting);
  const display = [...screen.filter((item) => !waiting(item)), ...inTicketOrder(unread)];

  const messages = () => screen.flatMap(({ name, ticket }) => (ticket === undefined ? [] : [name]));
  const moves = order.settled(true);
  expect(moves, acts.join(" ")).toBe(misplaced);
  if (moves) moveLast(unread);
  expect(messages()).toEqual(sent);
  expect(order.unread() || order.sent(false)).toBe(false);
  return { display: display.map(({ name }) => name), transcript, unseen };
}

it("shows the agent's transcript, then the unread messages, in every short history", () => {
  let played = 0;
  const visit = (acts: ReadonlyArray<Act>, running: boolean) => {
    const result = play(acts, running);
    if (result === undefined) return;
    played += 1;
    expect(result.display, acts.join(" ")).toEqual([...result.transcript, ...result.unseen]);
    if (acts.length < 6) for (const act of ACTS) visit([...acts, act], running);
  };
  visit([], true);
  visit([], false);
  expect(played).toBeGreaterThan(1000);
});
