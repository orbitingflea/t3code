import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import { makeSharedAcpProcesses } from "./SharedAcpProcess.ts";

interface AgentMessage {
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
}

/** An agent in memory. `answer` returns the result of a request, or undefined to leave it open. */
const makeAgent = Effect.fnUntraced(function* (
  answer: (message: AgentMessage, count: number) => unknown,
) {
  const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  const received = yield* Queue.unbounded<AgentMessage>();
  const log: Array<AgentMessage> = [];
  let sessions = 0;
  const say = (message: object) =>
    Queue.offer(
      stdout,
      new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`),
    );
  const end = (code: number) =>
    Deferred.succeed(exit, ChildProcessSpawner.ExitCode(code)).pipe(
      Effect.andThen(Queue.end(stdout)),
      Effect.asVoid,
    );
  const child = ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Deferred.await(exit),
    exitStatus: Deferred.await(exit).pipe(
      Effect.map((code): ChildProcessSpawner.ExitStatus => ({ _tag: "Exited", code })),
    ),
    isRunning: Deferred.isDone(exit).pipe(Effect.map((done) => !done)),
    kill: () => end(143),
    stdin: Sink.forEach((chunk: Uint8Array) =>
      Effect.gen(function* () {
        for (const line of new TextDecoder().decode(chunk).split("\n").filter(Boolean)) {
          const message = JSON.parse(line) as AgentMessage;
          log.push(message);
          if (message.method === "session/new") sessions += 1;
          const result = message.method === undefined ? undefined : answer(message, sessions);
          if (message.id !== undefined && result !== undefined) {
            yield* say({ id: message.id, result });
          }
          yield* Queue.offer(received, message);
        }
      }),
    ),
    stdout: Stream.fromQueue(stdout),
    stderr: Stream.never,
    all: Stream.never,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
  const next = (method: string | undefined) =>
    Queue.take(received).pipe(
      Effect.repeat({ until: (message: AgentMessage) => message.method === method }),
    );
  return {
    say,
    end,
    next,
    sent: (method: string) => log.filter((message) => message.method === method),
    exited: Deferred.await(exit),
    agent: { child, beginTeardown: () => {} },
  };
});

const answerLikeAnAgent = (message: AgentMessage, count: number) => {
  switch (message.method) {
    case "initialize":
      return {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
      };
    case "session/new":
      return { sessionId: `session-${count}` };
    case "authenticate":
    case "session/close":
    case "session/resume":
      return {};
    default:
      return undefined;
  }
};

const setup = Effect.fnUntraced(function* (
  answer: Parameters<typeof makeAgent>[0] = answerLikeAnAgent,
) {
  const agents: Array<Effect.Success<ReturnType<typeof makeAgent>>> = [];
  const opened: Array<string> = [];
  const processes = yield* makeSharedAcpProcesses<void>();
  const connect = Effect.fnUntraced(function* (name: string, resumeSessionId?: string) {
    const scope = yield* Scope.make();
    const updates = yield* Queue.unbounded<string>();
    const resuming = yield* Deferred.make<void>();
    const runtime = yield* AcpSessionRuntime.make({
      spawn: { command: "unused", args: [] },
      connect: processes
        .connect({
          key: "agent",
          start: Effect.gen(function* () {
            const agent = yield* makeAgent(answer);
            yield* Effect.addFinalizer(() => agent.end(143));
            agents.push(agent);
            return { launch: undefined, agent: agent.agent };
          }),
          onSession: (_, sessionId) => Effect.sync(() => opened.push(`${name}:${sessionId}`)),
        })
        .pipe(Effect.map(({ agent }) => agent)),
      cwd: `/${name}`,
      clientInfo: { name: "test", version: "0" },
      authMethodId: "test",
      authenticateEagerly: true,
      requestLogger: ({ method }) =>
        method === "session/resume" ? Deferred.succeed(resuming, undefined) : Effect.void,
      cancelBehavior: "wait-for-prompt",
      ...(resumeSessionId === undefined ? {} : { resumeSessionId, resumeMethod: "resume" }),
    }).pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.die("a shared agent is not spawned per session")),
      ),
    );
    yield* runtime.handleSessionUpdate(({ sessionId, update }) =>
      Queue.offer(
        updates,
        `${sessionId}:${update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? update.content.text : ""}`,
      ),
    );
    return {
      runtime,
      updates,
      resuming: Deferred.await(resuming),
      close: Scope.close(scope, Exit.void),
    };
  });
  return { agents, opened, connect };
});

const chunk = (sessionId: string, text: string) => ({
  method: "session/update",
  params: {
    sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  },
});

describe("makeSharedAcpProcesses", () => {
  it.effect("keeps each client's session to itself on one signed-in process", () =>
    Effect.gen(function* () {
      const { agents, opened, connect } = yield* setup();
      const [a, b] = yield* Effect.all([connect("a"), connect("b")]);
      yield* Effect.all([a.runtime.start(), b.runtime.start()], { concurrency: "unbounded" });
      const agent = agents[0]!;
      expect(agents).toHaveLength(1);
      expect(agent.sent("initialize")).toHaveLength(1);
      expect(agent.sent("authenticate")).toHaveLength(1);
      expect(opened.toSorted()).toEqual(["a:session-1", "b:session-2"]);

      yield* a.runtime.handleRequestPermission(() =>
        Effect.succeed({ outcome: { outcome: "selected", optionId: "a" } }),
      );
      yield* b.runtime.handleRequestPermission(() =>
        Effect.succeed({ outcome: { outcome: "selected", optionId: "b" } }),
      );
      yield* agent.say(chunk("session-2", "for b"));
      yield* agent.say(chunk("session-1", "for a"));
      expect(yield* Queue.take(a.updates)).toBe("session-1:for a");
      expect(yield* Queue.take(b.updates)).toBe("session-2:for b");
      yield* agent.say({
        id: "ask",
        method: "session/request_permission",
        params: {
          sessionId: "session-2",
          toolCall: { toolCallId: "tool" },
          options: [{ optionId: "b", name: "Allow", kind: "allow_once" }],
        },
      });
      expect(yield* agent.next(undefined)).toMatchObject({
        id: "ask",
        result: { outcome: { optionId: "b" } },
      });

      // Both clients number their own requests, so these two prompts carry the same ID.
      const prompts = yield* Effect.forEach([a, b], ({ runtime }) =>
        runtime.prompt({ prompt: [] }).pipe(Effect.forkChild({ startImmediately: true })),
      );
      yield* agent.next("session/prompt");
      yield* agent.next("session/prompt");
      for (const { id, params } of agent.sent("session/prompt")) {
        yield* agent.say({
          id,
          result: { stopReason: params?.sessionId === "session-1" ? "end_turn" : "refusal" },
        });
      }
      expect((yield* Fiber.join(prompts[0]!)).stopReason).toBe("end_turn");
      expect((yield* Fiber.join(prompts[1]!)).stopReason).toBe("refusal");
    }),
  );

  it.effect("ends one client's session without the others, and the process with the last", () =>
    Effect.gen(function* () {
      const { agents, connect } = yield* setup((message, count) =>
        message.method === "session/close" ? undefined : answerLikeAnAgent(message, count),
      );
      const [a, b] = yield* Effect.all([connect("a"), connect("b")]);
      yield* a.runtime.start();
      yield* b.runtime.start();
      const agent = agents[0]!;
      const closing = yield* a.close.pipe(Effect.forkChild({ startImmediately: true }));
      const { id, params } = yield* agent.next("session/close");
      expect(params).toEqual({ sessionId: "session-1" });
      yield* agent.say(chunk("session-2", "still here"));
      expect(yield* Queue.take(b.updates)).toBe("session-2:still here");

      // As after Stop: the thread reopens its session while its old connection still closes it.
      const again = yield* connect("a", "session-1");
      const reopening = yield* again.runtime
        .start()
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* again.resuming;
      // Sent after the resume, so it would arrive after it.
      yield* b.runtime.prompt({ prompt: [] }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* agent.next("session/prompt");
      expect(agent.sent("session/resume")).toHaveLength(0);
      yield* agent.say({ id, result: {} });
      yield* Fiber.join(closing);
      yield* Fiber.join(reopening);
      expect(agent.sent("session/close")).toHaveLength(1);
      yield* agent.say(chunk("session-1", "back"));
      expect(yield* Queue.take(again.updates)).toBe("session-1:back");
      yield* Effect.all([again.close, b.close], { concurrency: "unbounded" });
      expect(yield* agent.exited).toBe(143);

      yield* (yield* connect("c")).runtime.start();
      expect(agents).toHaveLength(2);
    }),
  );

  it.effect.each([
    { answer: "failure", late: { error: { code: -32603, message: "no" } }, closed: [] },
    { answer: "success", late: { result: {} }, closed: [{ sessionId: "saved" }] },
  ])("reopens a session only after the late $answer of an abandoned attempt", ({ late, closed }) =>
    Effect.gen(function* () {
      const { agents, connect } = yield* setup((message, count) =>
        message.method === "session/resume" ? undefined : answerLikeAnAgent(message, count),
      );
      const other = yield* connect("other");
      yield* other.runtime.start();
      const agent = agents[0]!;
      const abandoned = yield* connect("a", "saved");
      yield* abandoned.runtime.start().pipe(Effect.forkChild({ startImmediately: true }));
      const first = yield* agent.next("session/resume");
      yield* abandoned.close;

      const again = yield* connect("a", "saved");
      const started = yield* again.runtime
        .start()
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* again.resuming;
      yield* other.runtime
        .prompt({ prompt: [] })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* agent.next("session/prompt");
      expect(agent.sent("session/resume")).toHaveLength(1);

      yield* agent.say({ id: first.id, ...late });
      const second = yield* agent.next("session/resume");
      expect(agent.sent("session/close").map(({ params }) => params)).toEqual(closed);
      yield* agent.say({ id: second.id, result: {} });
      yield* Fiber.join(started);
      yield* agent.say(chunk("saved", "mine"));
      expect(yield* Queue.take(again.updates)).toBe("saved:mine");
    }),
  );

  it.effect("retries a session in a new process when the agent never answers for it", () =>
    Effect.gen(function* () {
      let stuck = true;
      const { agents, connect } = yield* setup((message, count) =>
        stuck && message.method === "session/resume"
          ? undefined
          : answerLikeAnAgent(message, count),
      );
      const other = yield* connect("other");
      yield* other.runtime.start();
      const abandoned = yield* connect("a", "saved");
      yield* abandoned.runtime.start().pipe(Effect.forkChild({ startImmediately: true }));
      yield* agents[0]!.next("session/resume");
      yield* abandoned.close;
      yield* TestClock.adjust("20 seconds");
      stuck = false;

      const again = yield* connect("a", "saved");
      yield* again.runtime.start();
      expect(agents).toHaveLength(2);
      yield* agents[1]!.say(chunk("saved", "mine"));
      expect(yield* Queue.take(again.updates)).toBe("saved:mine");
      // The first process still serves whoever was on it.
      yield* agents[0]!.say(chunk("session-1", "still here"));
      expect(yield* Queue.take(other.updates)).toBe("session-1:still here");
    }),
  );

  it.effect.each([
    { answer: "no answer", error: undefined },
    { answer: "a refusal", error: { code: -32603, message: "busy" } },
  ])("ends the process when closing a session gets $answer", ({ error }) =>
    Effect.gen(function* () {
      const { agents, connect } = yield* setup((message, count) =>
        message.method === "session/close" ? undefined : answerLikeAnAgent(message, count),
      );
      const [a, b] = yield* Effect.all([connect("a"), connect("b")]);
      yield* a.runtime.start();
      yield* b.runtime.start();
      const agent = agents[0]!;
      const closing = yield* a.close.pipe(Effect.forkChild({ startImmediately: true }));
      const { id } = yield* agent.next("session/close");
      if (error === undefined) yield* TestClock.adjust("5 seconds");
      else yield* agent.say({ id, error });
      yield* Fiber.join(closing);
      expect(yield* agent.exited).toBe(143);
      const failure = yield* b.runtime.prompt({ prompt: [] }).pipe(Effect.flip);
      expect(failure).toMatchObject({ _tag: "AcpProcessExitedError", code: 143 });
    }),
  );

  it.effect(
    "completes containment when one client closes while another keeps the shared process alive",
    () =>
      Effect.gen(function* () {
        const { agents, connect } = yield* setup();
        const [a, b] = yield* Effect.all([connect("a"), connect("b")]);
        yield* a.runtime.start();
        yield* b.runtime.start();
        const agent = agents[0]!;

        yield* a.close;
        yield* a.runtime.containAfterClose!;

        yield* agent.say(chunk("session-2", "still alive"));
        expect(yield* Queue.take(b.updates)).toBe("session-2:still alive");

        yield* b.close;
        yield* b.runtime.containAfterClose!;
        expect(yield* agent.exited).toBe(143);
      }),
  );

  it.effect(
    "reports detached connection exitStatus and isRunning without masking a stopped process",
    () =>
      Effect.gen(function* () {
        const processes = yield* makeSharedAcpProcesses<void>();
        const agent = yield* makeAgent(answerLikeAnAgent);
        const start = Effect.succeed({ launch: undefined, agent: agent.agent });

        const scopeA = yield* Scope.make();
        const connA = yield* processes
          .connect({ key: "agent", start, onSession: () => Effect.void })
          .pipe(Effect.provideService(Scope.Scope, scopeA));

        const scopeB = yield* Scope.make();
        const connB = yield* processes
          .connect({ key: "agent", start, onSession: () => Effect.void })
          .pipe(Effect.provideService(Scope.Scope, scopeB));

        expect(yield* connA.agent.child.isRunning).toBe(true);
        expect(yield* connB.agent.child.isRunning).toBe(true);

        yield* Scope.close(scopeA, Exit.void);
        const detachedStatus = yield* connA.agent.child.exitStatus.pipe(
          Effect.timeoutOption("50 millis"),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust("50 millis");
        expect(yield* Fiber.join(detachedStatus)).toEqual(
          Option.some({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(0),
          }),
        );
        expect(yield* connA.agent.child.isRunning).toBe(false);
        expect(yield* connB.agent.child.isRunning).toBe(true);

        yield* Scope.close(scopeB, Exit.void);
        const exitStatusSettled = yield* Deferred.make<ChildProcessSpawner.ExitStatus>();
        const exitStatusFiber = yield* connB.agent.child.exitStatus.pipe(
          Effect.tap((status) => Deferred.succeed(exitStatusSettled, status)),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.yieldNow;
        expect(yield* Deferred.isDone(exitStatusSettled)).toBe(false);
        expect(yield* connB.agent.child.isRunning).toBe(true);

        yield* agent.end(143);
        expect(yield* Fiber.join(exitStatusFiber)).toEqual({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(143),
        });
        expect(yield* connB.agent.child.isRunning).toBe(false);
        expect(yield* connA.agent.child.exitStatus).toEqual({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(0),
        });
        expect(yield* connA.agent.child.exitCode).toBe(ChildProcessSpawner.ExitCode(0));
      }),
  );

  it.effect(
    "preserves the real exit status when the shared process exits before a connection closes",
    () =>
      Effect.gen(function* () {
        const processes = yield* makeSharedAcpProcesses<void>();
        const agent = yield* makeAgent(answerLikeAnAgent);
        const start = Effect.succeed({ launch: undefined, agent: agent.agent });

        const scopeA = yield* Scope.make();
        const connA = yield* processes
          .connect({ key: "agent", start, onSession: () => Effect.void })
          .pipe(Effect.provideService(Scope.Scope, scopeA));

        const scopeB = yield* Scope.make();
        yield* processes
          .connect({ key: "agent", start, onSession: () => Effect.void })
          .pipe(Effect.provideService(Scope.Scope, scopeB));

        yield* agent.end(1);
        yield* Scope.close(scopeA, Exit.void);

        expect(yield* connA.agent.child.exitStatus).toEqual({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(1),
        });
        expect(yield* connA.agent.child.exitCode).toBe(ChildProcessSpawner.ExitCode(1));
        expect(yield* connA.agent.child.isRunning).toBe(false);
      }),
  );

  it.effect(
    "waits for underlying process exitStatus when session/close fails and stops the shared process",
    () =>
      Effect.gen(function* () {
        const processes = yield* makeSharedAcpProcesses<void>();
        const agent = yield* makeAgent((message, count) =>
          message.method === "session/close" ? undefined : answerLikeAnAgent(message, count),
        );
        const start = Effect.succeed({ launch: undefined, agent: agent.agent });

        const scopeA = yield* Scope.make();
        const connA = yield* processes
          .connect({ key: "agent", start, onSession: () => Effect.void })
          .pipe(Effect.provideService(Scope.Scope, scopeA));
        const runtimeA = yield* AcpSessionRuntime.make({
          spawn: { command: "unused", args: [] },
          connect: Effect.succeed(connA.agent),
          cwd: "/a",
          clientInfo: { name: "test", version: "0" },
          authMethodId: "test",
          authenticateEagerly: true,
          cancelBehavior: "wait-for-prompt",
        }).pipe(
          Effect.provideService(Scope.Scope, scopeA),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.die("unused")),
          ),
        );

        const scopeB = yield* Scope.make();
        const connB = yield* processes
          .connect({ key: "agent", start, onSession: () => Effect.void })
          .pipe(Effect.provideService(Scope.Scope, scopeB));

        const scopeC = yield* Scope.make();
        yield* processes
          .connect({ key: "agent", start, onSession: () => Effect.void })
          .pipe(Effect.provideService(Scope.Scope, scopeC));

        yield* runtimeA.start();

        const closingA = yield* Scope.close(scopeA, Exit.void).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const { id } = yield* agent.next("session/close");
        yield* agent.say({ id, error: { code: -32603, message: "busy" } });
        yield* Fiber.join(closingA);
        yield* Scope.close(scopeB, Exit.void);

        const exitStatusSettledA = yield* Deferred.make<ChildProcessSpawner.ExitStatus>();
        const exitStatusFiberA = yield* connA.agent.child.exitStatus.pipe(
          Effect.tap((status) => Deferred.succeed(exitStatusSettledA, status)),
          Effect.forkChild({ startImmediately: true }),
        );
        const exitStatusSettledB = yield* Deferred.make<ChildProcessSpawner.ExitStatus>();
        const exitStatusFiberB = yield* connB.agent.child.exitStatus.pipe(
          Effect.tap((status) => Deferred.succeed(exitStatusSettledB, status)),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.yieldNow;
        expect(yield* Deferred.isDone(exitStatusSettledA)).toBe(false);
        expect(yield* Deferred.isDone(exitStatusSettledB)).toBe(false);
        expect(yield* connA.agent.child.isRunning).toBe(true);
        expect(yield* connB.agent.child.isRunning).toBe(true);

        yield* agent.end(143);
        expect(yield* Fiber.join(exitStatusFiberA)).toEqual({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(143),
        });
        expect(yield* Fiber.join(exitStatusFiberB)).toEqual({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(143),
        });
        expect(yield* connA.agent.child.isRunning).toBe(false);
        expect(yield* connB.agent.child.isRunning).toBe(false);
      }),
  );
});
