import { expect, it } from "@effect/vitest";

import { createTranscriptOrder } from "./index.ts";

type Act = "send" | "write" | "end" | "end-with-call" | "call" | "tools-done";
type Doing = "resting" | "thinking" | "owing" | "using";

const ACTS: ReadonlyArray<Act> = ["send", "write", "end", "end-with-call", "call", "tools-done"];

/** An agent, and a screen that only learns the order's answers. */
function play(acts: ReadonlyArray<Act>, running: boolean) {
  const order = createTranscriptOrder();
  order.start(running);
  let doing: Doing = running ? "thinking" : "resting";
  const transcript: Array<string> = [];
  let unseen: Array<string> = [];
  let screen: Array<{ readonly name: string; readonly ticket?: bigint }> = [];
  let shownRead = new Set<string>();

  const step = () => {
    if (doing !== "resting" && doing !== "using") return;
    doing = "thinking";
    transcript.push(...unseen);
    unseen = [];
  };
  const showReads = (reads: boolean) => {
    const read = screen.filter(
      ({ name, ticket }) => ticket !== undefined && order.isRead(ticket) && !shownRead.has(name),
    );
    expect(read.length > 0).toBe(reads);
    if (order.moves()) screen = [...screen.filter((item) => !read.includes(item)), ...read];
    shownRead = new Set([...shownRead, ...read.map(({ name }) => name)]);
  };

  for (const [index, act] of acts.entries()) {
    const name = `${act}-${index}`;
    switch (act) {
      case "send": {
        const waits = order.sent();
        unseen.push(name);
        screen.push({ name, ticket: order.last() });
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
    }
  }
  const waiting = ({ ticket }: (typeof screen)[number]) =>
    ticket !== undefined && !order.isRead(ticket);
  const display = [...screen.filter((item) => !waiting(item)), ...screen.filter(waiting)];

  const sent = acts.flatMap((act, index) => (act === "send" ? [`send-${index}`] : []));
  const messages = () => screen.flatMap(({ name, ticket }) => (ticket === undefined ? [] : [name]));
  const unread = screen.filter(waiting);
  const overtaken = messages().join() !== sent.join();
  expect(order.settled(), acts.join(" ")).toBe(overtaken);
  if (overtaken) screen = [...screen.filter((item) => !unread.includes(item)), ...unread];
  expect(messages()).toEqual(sent);
  expect(order.unread() || order.sent()).toBe(false);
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
