import { describe, expect, it } from "@effect/vitest";
import { CommandId, type ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { isRunnerSubscribed } from "@t3tools/contracts/fork/logicalSession";
import { HIDDEN_THREAD_TAG, isHiddenThread } from "@t3tools/contracts/fork/sidebarHidden";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { createLiveVoiceContextRecord } from "@t3tools/shared/fork/liveVoicePrompt";
import * as Effect from "effect/Effect";

import { ProviderEvents } from "../../../testkit/story/ProviderEvents.ts";
import { Thread } from "../../../testkit/story/ThreadCommands.ts";
import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import { makeHiddenOrganizeCommand } from "../sidebarHidden/SidebarHidden.ts";
import { validateRunnerModelSelection } from "./LogicalRunnerTools.ts";
import { CODEX, DISABLED_FOR_PROJECT, MAIN, makeChat } from "./logicalRunners.testkit.ts";

const runEnded =
  (threadId: ThreadId, status: "interrupted" | "rolled_back" | "completed") =>
  (event: OrchestrationV2DomainEvent) =>
    event.type === "run.updated" && event.threadId === threadId && event.payload.status === status;

const archived = (threadId: ThreadId) => (event: OrchestrationV2DomainEvent) =>
  event.type === "thread.archived" && event.threadId === threadId;

/** The user asks, and the main agent adds one runner and ends its turn. */
const withRunner = (name: string, options = {}) =>
  Effect.gen(function* () {
    const chat = yield* makeChat;
    yield* chat.userSays("Ship both projects.");
    yield* chat.given(MAIN);
    const runner = yield* chat.create(name, options);
    const first = yield* chat.given(runner);
    yield* chat.ends(MAIN, "I added one.");
    return { ...chat, runner, first };
  });

describe.concurrent("runners of one chat", () => {
  it.live("gives a new runner its task, the chat so far, and the chat's checkout", () =>
    Effect.gen(function* () {
      const { threads, workspace, runner, first } = yield* withRunner("docs");
      expect(first.text).toContain("Work on docs.");
      expect(first.text).toContain("User: Ship both projects.");
      expect(first.text).toContain("You are the runner `docs`");
      expect(first.cwd).toBe(workspace);
      const shell = yield* threads.getThreadShell(runner);
      expect(shell?.tags).toContain(HIDDEN_THREAD_TAG);
    }).pipe(Effect.scoped),
  );

  it.live("shows a runner's text in the chat and tells the main agent at its next message", () =>
    Effect.gen(function* () {
      const { runner, tells, shown, userSays, given } = yield* withRunner("docs");
      // The main agent answered after this runner's turn began.
      const refused = yield* tells(runner, "Docs are live.").pipe(Effect.flip);
      expect(refused.message).toContain("I added one.");
      expect(yield* shown).toEqual([]);

      yield* tells(runner, "Docs are live.");
      expect(yield* shown).toEqual(["Docs are live."]);

      yield* userSays("What now?");
      const next = yield* given(MAIN);
      expect(next.text).toContain("Docs are live.");
      expect(next.text).toContain("You are the runner `main`");
    }).pipe(Effect.scoped),
  );

  it.live("holds a runner back until it has read what the user wrote meanwhile", () =>
    Effect.gen(function* () {
      const { runner, tells, shown, userSays, given } = yield* withRunner("docs");
      yield* tells(runner, "x").pipe(Effect.flip);
      yield* userSays("Stop using the old logo.");
      yield* given(MAIN);

      const refused = yield* tells(runner, "I used the old logo.").pipe(Effect.flip);
      expect(refused.code).toBe("unread_agent_speech");
      expect(refused.message).toContain("User: Stop using the old logo.");
      expect(refused.message).not.toContain("I added one.");
      yield* tells(runner, "I switched to the new logo.");
      expect(yield* shown).toEqual(["I switched to the new logo."]);
    }).pipe(Effect.scoped),
  );

  it.live("wakes only mentioned runners: a new turn when idle, a steer when busy", () =>
    Effect.gen(function* () {
      const {
        runners,
        create,
        given,
        ends,
        waiting,
        userSays,
        runner: docs,
      } = yield* withRunner("docs");
      yield* userSays("And an API.");
      yield* given(MAIN);
      const api = yield* create("api");
      yield* given(api);
      yield* ends(docs, "[SILENT]");

      yield* runners.post({ callerThreadId: api, text: "The port is 4000.", mentions: [] });
      yield* runners.post({ callerThreadId: api, text: "Document port 4000.", mentions: ["docs"] });
      const woken = yield* given(docs);
      expect(woken.kind).toBe("turn");
      expect(woken.text).toContain('<runner_post from="api">\nDocument port 4000.');
      expect(woken.text).toContain("User: And an API.");
      expect(woken.text).not.toContain("The port is 4000.");

      yield* runners.post({ callerThreadId: docs, text: "Done, please check.", mentions: ["api"] });
      const steered = yield* given(api);
      expect(steered).toMatchObject({ kind: "steer" });
      expect(steered.text).toContain("Done, please check.");
      expect(yield* waiting(MAIN)).toBe(0);

      const board = yield* runners.board({ callerThreadId: api });
      expect(board.posts.map(({ from, text }) => [from, text])).toEqual([
        ["api", "The port is 4000."],
        ["api", "Document port 4000."],
        ["docs", "Done, please check."],
      ]);
      expect(board.runners.map(({ name, running }) => [name, running])).toEqual([
        ["main", true],
        ["docs", true],
        ["api", true],
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("holds a runner back while a mention of it is unread, and not for other posts", () =>
    Effect.gen(function* () {
      const { runners, runner, tells, shown, given, provider } = yield* withRunner("docs");
      yield* tells(runner, "x").pipe(Effect.flip);
      yield* runners.post({ callerThreadId: MAIN, text: "Unrelated.", mentions: [] });
      yield* tells(runner, "First page is up.");

      yield* runners.post({ callerThreadId: MAIN, text: "Do not publish.", mentions: ["docs"] });
      yield* given(runner);
      yield* provider(ProviderEvents.steerUpdated(runner, { status: "pending" }));
      const refused = yield* tells(runner, "Published.").pipe(Effect.flip);
      expect(refused.message).toContain("Do not publish.");
      yield* tells(runner, "I kept it private.");
      expect(yield* shown).toEqual(["First page is up.", "I kept it private."]);
    }).pipe(Effect.scoped),
  );

  it.live("passes the user's messages to runners that receive them and to no other", () =>
    Effect.gen(function* () {
      const { create, given, ends, waiting, userSays, runner: docs } = yield* withRunner("docs");
      yield* userSays("Add a second listener.");
      yield* given(MAIN);
      const listener = yield* create("listener", { receivesUserMessages: true });
      yield* given(listener);
      yield* ends(MAIN, "[SILENT]");
      yield* ends(listener, "[SILENT]");

      yield* userSays("Is it raining?");
      yield* given(MAIN);
      const heard = yield* given(listener);
      expect(heard.kind).toBe("turn");
      expect(heard.text).toContain("Is it raining?");
      expect(heard.text.split("Is it raining?")).toHaveLength(2);
      expect(heard.text).not.toContain("Add a second listener.");
      expect(yield* waiting(docs)).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.live("lets only a manager change the runners, and never to a name in use", () =>
    Effect.gen(function* () {
      const { runners, create, given, until, tells, shown, runner } = yield* withRunner("docs");
      const messageOf = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
        Effect.map(Effect.flip(effect), ({ message }) => message);
      expect(yield* messageOf(create("more", { callerThreadId: runner }))).toContain("Ask `main`");
      expect(yield* messageOf(create("docs"))).toContain("already has a runner named `docs`");
      expect(yield* messageOf(create("main"))).toContain("already has a runner named `main`");
      expect(
        yield* messageOf(runners.post({ callerThreadId: MAIN, text: "Hi", mentions: ["nobody"] })),
      ).toContain("Runners: main, docs.");

      const lead = yield* create("lead", { canManageRunners: true });
      yield* given(lead);
      expect(yield* messageOf(runners.remove({ callerThreadId: lead, name: "lead" }))).toContain(
        "cannot remove itself",
      );
      yield* runners.remove({ callerThreadId: lead, name: "docs" });
      yield* until(archived(runner));
      expect(yield* messageOf(tells(runner, "Still here."))).toContain("stopped");
      expect(yield* shown).toEqual([]);
      const again = yield* create("docs", { callerThreadId: lead });
      expect(again).not.toBe(runner);
    }).pipe(Effect.scoped),
  );

  it.live("stops every runner with the chat, and a mention puts one back to work", () =>
    Effect.gen(function* () {
      const { runners, runner, tells, shown, given, userSays, command, until } =
        yield* withRunner("docs");
      yield* userSays("Wait.");
      yield* given(MAIN);
      yield* command(Thread.stop(MAIN));
      yield* until(runEnded(runner, "interrupted"));
      expect((yield* tells(runner, "Too late.").pipe(Effect.flip)).code).toBe("stale_generation");

      yield* userSays("Go on.");
      yield* given(MAIN);
      yield* runners.post({ callerThreadId: MAIN, text: "Go on.", mentions: ["docs"] });
      const woken = yield* given(runner);
      expect(woken.kind).toBe("turn");
      yield* tells(runner, "Back at work.");
      expect(yield* shown).toEqual(["Back at work."]);
    }).pipe(Effect.scoped),
  );

  it.live("keeps runners at work when the user's message replaces the main agent's turn", () =>
    Effect.gen(function* () {
      const { runner, tells, shown, given, userSays, command } = yield* withRunner("docs");
      yield* userSays("Explain.");
      yield* given(MAIN);
      yield* command(Thread.restart(MAIN, "No, be brief."));
      yield* given(MAIN);
      yield* tells(runner, "x").pipe(Effect.flip);
      yield* tells(runner, "Docs are live.");
      expect(yield* shown).toEqual(["Docs are live."]);
    }).pipe(Effect.scoped),
  );

  it.live("rolls the whole chat back: later runners go, earlier ones start over", () =>
    Effect.gen(function* () {
      const chat = yield* withRunner("docs");
      const { runners, runner: docs, tells, given, ends, userSays, create, command, until } = chat;
      yield* tells(docs, "x").pipe(Effect.flip);
      yield* tells(docs, "Docs are live.");
      yield* userSays("Now an API.");
      yield* given(MAIN);
      const api = yield* create("api");
      yield* given(api);
      yield* ends(MAIN, "[SILENT]");

      yield* command(Thread.rollback(MAIN, 1, { restoreFiles: false }));
      yield* until(archived(api));
      yield* until(runEnded(docs, "interrupted"));
      expect((yield* tells(docs, "Late.").pipe(Effect.flip)).code).toBe("stale_generation");

      yield* userSays("Only docs, then.");
      yield* given(MAIN);
      yield* runners.post({ callerThreadId: MAIN, text: "Carry on.", mentions: ["docs"] });
      const woken = yield* given(docs);
      expect(woken.text).toContain("<runner_task>\nWork on docs.");
      expect(woken.text).toContain("User: Ship both projects.");
      expect(woken.text).toContain("User: Only docs, then.");
      expect(woken.text).not.toContain("Now an API.");
      const board = yield* runners.board({ callerThreadId: MAIN });
      expect(board.runners.map(({ name }) => name)).toEqual(["main", "docs"]);
    }).pipe(Effect.scoped),
  );

  it.live("ends a task that only a rolled-back turn delegated, and its result wakes nobody", () =>
    Effect.gen(function* () {
      const { threads, given, ends, userSays, command, until, waiting } = yield* withRunner("docs");
      const taskOf = (index: number) =>
        Effect.map(threads.getThreadProjection(MAIN), ({ subagents }) => subagents[index]!);
      yield* userSays("Look into the tests.");
      yield* given(MAIN);
      yield* command(Thread.delegate(MAIN, "Fix the tests."));
      const child = (yield* taskOf(0)).childThreadId!;
      yield* given(child);
      yield* ends(MAIN, "[SILENT]");

      yield* command(Thread.rollback(MAIN, 1, { restoreFiles: false }));
      yield* until(runEnded(child, "interrupted"));
      yield* until(
        (event) =>
          event.type === "subagent.updated" &&
          event.payload.childThreadId === child &&
          event.payload.status === "interrupted",
      );
      expect((yield* taskOf(0)).completionDelivery?.state).toBe("disposed");
      yield* userSays("Something else.");
      expect((yield* given(MAIN)).text).toContain("Something else.");
      expect(yield* waiting(MAIN)).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.live("keeps what a runner delegated before the rollback point and ends what came after", () =>
    Effect.gen(function* () {
      const { threads, runners, runner, given, ends, userSays, command, until } =
        yield* withRunner("docs");
      const taskOf = (index: number) =>
        Effect.map(threads.getThreadProjection(runner), ({ subagents }) => subagents[index]!);
      yield* command(Thread.delegate(runner, "Check the links."));
      const earlier = (yield* taskOf(0)).childThreadId!;
      yield* given(earlier);
      yield* ends(runner, "[SILENT]");
      yield* userSays("Translate the docs too.");
      yield* given(MAIN);
      yield* runners.post({ callerThreadId: MAIN, text: "Translate them.", mentions: ["docs"] });
      yield* given(runner);
      yield* command(Thread.delegate(runner, "Translate the docs."));
      const later = (yield* taskOf(1)).childThreadId!;
      yield* given(later);
      yield* ends(MAIN, "[SILENT]");

      yield* command(Thread.rollback(MAIN, 1, { restoreFiles: false }));
      yield* until(runEnded(runner, "interrupted"));
      yield* until(runEnded(later, "interrupted"));
      expect((yield* taskOf(1)).completionDelivery?.state).toBe("disposed");
      expect((yield* taskOf(0)).status).toBe("running");

      yield* ends(earlier, "Two links are dead.");
      const next = yield* given(runner);
      expect(next.text).toContain("Two links are dead.");
      expect(next.text).toContain("<runner_task>\nWork on docs.");
      expect(next.text).not.toContain("Translate the docs too.");
    }).pipe(Effect.scoped),
  );

  it.live("lists a runner's hidden thread while it waits for the user's approval", () =>
    Effect.gen(function* () {
      const { runner, threads, provider, command, until } = yield* withRunner("docs");
      const tagged = (hidden: boolean) => (event: OrchestrationV2DomainEvent) =>
        event.type === "thread.tags-updated" &&
        event.threadId === runner &&
        isHiddenThread(event.payload) === hidden;
      yield* provider(ProviderEvents.approvalRequest(runner, { id: "push" }));
      yield* until(tagged(false));
      const since = yield* threads.getThreadEventSequence(runner);
      yield* command(Thread.respond(runner, "push", { decision: "accept" }));
      yield* until(tagged(true), since);
    }).pipe(Effect.scoped),
  );

  it.live("keeps runners at work when the main agent's turn is cut off without a stop", () =>
    Effect.gen(function* () {
      const { runner, userSays, given, provider, until, tells, shown } = yield* withRunner("docs");
      yield* userSays("And the changelog?");
      yield* given(MAIN);
      yield* provider(ProviderEvents.noWait(ProviderEvents.turnInterrupted(MAIN)));
      yield* until(runEnded(MAIN, "interrupted"));
      expect((yield* tells(runner, "Docs are live.").pipe(Effect.flip)).code).toBe(
        "unread_agent_speech",
      );
      yield* tells(runner, "Docs are live.");
      expect(yield* shown).toEqual(["Docs are live."]);
    }).pipe(Effect.scoped),
  );

  it.live("takes a runner out of the chat when the user archives its thread", () =>
    Effect.gen(function* () {
      const { runner, command, given, userSays, runners, create } = yield* withRunner("docs");
      const api = yield* create("api", { receivesUserMessages: true });
      yield* given(api);
      yield* command(Thread.archive(runner));
      // The user's message reaches `api` only after the archive has been handled.
      yield* userSays("Docs are done.");
      yield* given(api);
      const board = yield* runners.board({ callerThreadId: MAIN });
      expect(board.runners.map(({ name }) => name)).toEqual(["main", "api"]);
    }).pipe(Effect.scoped),
  );

  it.live("deletes the runners' threads with the chat", () =>
    Effect.gen(function* () {
      const { runner, command, until } = yield* withRunner("docs");
      yield* command(Thread.delete(MAIN));
      yield* until((event) => event.type === "thread.deleted" && event.threadId === runner);
    }).pipe(Effect.scoped),
  );

  it.live("asks once for a plain reply nobody saw, and tells main when a runner fails", () =>
    Effect.gen(function* () {
      const { runner, given, ends, provider, runners, shown } = yield* withRunner("docs");
      yield* ends(runner, "All done!");
      const bounced = yield* given(runner);
      expect(bounced.text).toContain("Nobody saw your final plain reply.");
      yield* ends(runner, "All done!");

      yield* runners.post({ callerThreadId: MAIN, text: "Try again.", mentions: ["docs"] });
      const again = yield* given(runner);
      expect(again.text).toContain("Try again.");
      yield* provider(ProviderEvents.turnFailed(runner, { message: "Out of tokens." }));
      const told = yield* given(MAIN);
      expect(told.text).toContain('<runner_post from="docs">');
      expect(told.text).toContain("turn failed");
      expect(yield* shown).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live("counts what a queued message carries as unread until a turn has taken it", () =>
    Effect.gen(function* () {
      const { runner, command, tells, shown } = yield* withRunner("docs");
      yield* command(Thread.queue(runner, "Check the links next.", { createdBy: "agent" }));
      const refused = yield* tells(runner, "Docs are live.").pipe(Effect.flip);
      expect(refused.message).toContain("I added one.");
      expect(yield* shown).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live("starts a rolled-back runner over when the user writes in its own thread", () =>
    Effect.gen(function* () {
      const chat = yield* withRunner("docs");
      const { runner, given, ends, userSays, command, until } = chat;
      yield* userSays("Drop the logo.");
      yield* given(MAIN);
      yield* ends(MAIN, "[SILENT]");
      yield* command(Thread.rollback(MAIN, 1, { restoreFiles: false }));
      yield* until(runEnded(runner, "interrupted"));

      yield* userSays("How far are you?", runner);
      const asked = yield* given(runner);
      expect(asked.text).toContain("<runner_task>\nWork on docs.");
      expect(asked.text).toContain("User: Ship both projects.");
      expect(asked.text).toContain("How far are you?");
      expect(asked.text).not.toContain("You are the runner");
      expect(asked.text).not.toContain("Drop the logo.");
    }).pipe(Effect.scoped),
  );

  it.live("does not wake a runner with broader access than the one that mentions it", () =>
    Effect.gen(function* () {
      const { runner, runners, waiting } = yield* withRunner("docs");
      const { unreached } = yield* runners
        .post({ callerThreadId: MAIN, text: "Delete it.", mentions: ["docs"] })
        .pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: "approval-required",
            interactionMode: "default",
          }),
        );
      expect(unreached).toEqual(["docs"]);
      expect(yield* waiting(runner)).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.live("lists a runner's hidden thread while it waits for a secret", () =>
    Effect.gen(function* () {
      const { runner, threads, until } = yield* withRunner("docs");
      const run = (yield* threads.getThreadProjection(runner)).runs.at(-1)!;
      yield* threads.dispatch({
        type: "secret_request.record",
        commandId: CommandId.make("test:secret"),
        threadId: runner,
        runId: run.id,
        nodeId: run.rootNodeId!,
        turnItemId: TurnItemId.make("item:secret"),
        label: "Token",
        reason: "To publish.",
        secretStatus: "pending",
      });
      yield* until(
        (event) =>
          event.type === "thread.tags-updated" &&
          event.threadId === runner &&
          !isHiddenThread(event.payload),
      );
    }).pipe(Effect.scoped),
  );

  it.live("keeps a runner's place in the chat when the user answers its question", () =>
    Effect.gen(function* () {
      const { runner, provider, command, given, ends } = yield* withRunner("docs");
      yield* provider(
        ProviderEvents.userInputRequest(runner, {
          id: "logo",
          responseMode: "message",
          questions: [{ id: "logo", header: "Logo", question: "Which logo?", options: [] }],
        }),
      );
      yield* ends(runner, "[SILENT]");
      yield* command(Thread.respond(runner, "logo", { answers: { logo: "The new one" } }));
      const answered = yield* given(runner);
      expect(answered.text).toContain("The new one");
      expect(answered.text).toContain("You are the runner `docs`");
    }).pipe(Effect.scoped),
  );

  it.live("leaves a runner's thread listed when the user listed it", () =>
    Effect.gen(function* () {
      const { runner, threads, provider, command, ends, given } = yield* withRunner("docs");
      yield* threads.dispatch(
        makeHiddenOrganizeCommand(
          { commandId: CommandId.make("test:unhide"), threadId: runner },
          "unhide",
        ),
      );
      yield* provider(ProviderEvents.approvalRequest(runner, { id: "push" }));
      yield* command(Thread.respond(runner, "push", { decision: "accept" }));
      // The runner is asked once about an unseen reply only after the answer has been handled.
      yield* ends(runner, "Pushed.");
      yield* given(runner);
      const shell = yield* threads.getThreadShell(runner);
      expect(shell !== null && isHiddenThread(shell)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.live("keeps a runner whose delegated task still runs, and removes it afterwards", () =>
    Effect.gen(function* () {
      const { runner, runners, threads, given, command, until } = yield* withRunner("docs");
      const names = Effect.map(runners.board({ callerThreadId: MAIN }), (board) =>
        board.runners.map(({ name }) => name),
      );
      yield* command(Thread.delegate(runner, "Fix the links."));
      const child = (yield* threads.getThreadProjection(runner)).subagents[0]!.childThreadId!;
      yield* given(child);
      const refused = yield* runners
        .remove({ callerThreadId: MAIN, name: "docs" })
        .pipe(Effect.flip);
      expect(refused.message).toContain("delegated tasks running");
      expect(yield* names).toEqual(["main", "docs"]);

      yield* command(Thread.stop(child));
      yield* until(
        (event) =>
          event.type === "subagent.updated" &&
          event.payload.childThreadId === child &&
          event.payload.status === "interrupted",
      );
      yield* runners.remove({ callerThreadId: MAIN, name: "docs" });
      expect(yield* names).toEqual(["main"]);
    }).pipe(Effect.scoped),
  );

  it.live("lets a runner start with a chosen model and switch models mid-flight", () =>
    Effect.gen(function* () {
      const { runners, threads, create, given, ends } = yield* makeChat;
      const docs = yield* create("docs", {
        modelSelection: { instanceId: CODEX, model: "model-alpha" },
      });
      yield* given(docs);

      const whileRunning = yield* runners.update({
        callerThreadId: MAIN,
        name: "docs",
        modelSelection: { instanceId: CODEX, model: "model-next" },
      });
      expect(whileRunning.message).toContain("takes effect on the next turn");

      const crossProviderRunning = yield* runners
        .update({
          callerThreadId: MAIN,
          name: "docs",
          modelSelection: { instanceId: ProviderInstanceId.make("codex-other"), model: "model-x" },
        })
        .pipe(Effect.flip);
      expect(crossProviderRunning.refused).toBe(true);
      expect(crossProviderRunning.message).toContain("while it is running");
      yield* ends(docs, "[SILENT]");

      const updated = yield* runners.update({
        callerThreadId: MAIN,
        name: "docs",
        modelSelection: { instanceId: CODEX, model: "model-beta" },
      });
      expect(updated.message).toContain("model-beta");
      expect(updated.message).not.toContain("next turn");
      expect((yield* threads.getThreadShell(docs))?.modelSelection.model).toBe("model-beta");

      const board = yield* runners.board({ callerThreadId: MAIN });
      expect(board.runners.find(({ name }) => name === "docs")?.model).toBe("model-beta");

      const selfUpdated = yield* runners.update({
        callerThreadId: docs,
        modelSelection: { instanceId: CODEX, model: "model-gamma" },
      });
      expect(selfUpdated.name).toBe("docs");
      expect((yield* threads.getThreadShell(docs))?.modelSelection.model).toBe("model-gamma");

      const refusedManager = yield* runners
        .update({
          callerThreadId: docs,
          name: "main",
          modelSelection: { instanceId: CODEX, model: "model-alpha" },
        })
        .pipe(Effect.flip);
      expect(refusedManager.refused).toBe(true);

      const refusedLimit = yield* runners
        .update({
          callerThreadId: MAIN,
          name: "docs",
          modelSelection: { instanceId: CODEX, model: "model-alpha" },
        })
        .pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: "approval-required",
            interactionMode: "default",
          }),
          Effect.flip,
        );
      expect(refusedLimit.message).toContain("Could not change the model");

      const refusedProjectDisabled = yield* runners
        .update({
          callerThreadId: MAIN,
          name: "docs",
          modelSelection: { instanceId: DISABLED_FOR_PROJECT, model: "claude-x" },
        })
        .pipe(Effect.flip);
      expect(refusedProjectDisabled.refused).toBe(true);
      expect(refusedProjectDisabled.message).toContain("disabled for this project");
    }).pipe(Effect.scoped),
  );

  it.effect("rejects unknown models, invalid options, and keeps held mode options", () =>
    Effect.gen(function* () {
      const provider: ServerProvider = {
        instanceId: CODEX,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2027-01-01T00:00:00.000Z",
        slashCommands: [],
        skills: [],
        models: [
          {
            slug: "model-a",
            name: "Model A",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [{ id: "high", label: "High" }],
                },
                {
                  id: "permissionMode",
                  label: "Mode",
                  type: "select",
                  role: "mode",
                  options: [{ id: "bypass", label: "Bypass" }],
                },
              ],
            },
          },
          {
            slug: "model-b",
            name: "Model B",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "permissionMode",
                  label: "Mode",
                  type: "select",
                  role: "mode",
                  options: [{ id: "bypass", label: "Bypass" }],
                },
              ],
            },
          },
        ],
      };

      const unknownModel = yield* validateRunnerModelSelection(
        [provider],
        { instanceId: CODEX, model: "missing-model" },
        "full-access",
        undefined,
      ).pipe(Effect.flip);
      expect(unknownModel.code).toBe("model_unavailable");

      const unknownOption = yield* validateRunnerModelSelection(
        [provider],
        { instanceId: CODEX, model: "model-a", options: [{ id: "bogus", value: "x" }] },
        "full-access",
        undefined,
      ).pipe(Effect.flip);
      expect(unknownOption.code).toBe("invalid_request");

      const preservedHeld = yield* validateRunnerModelSelection(
        [provider],
        {
          instanceId: CODEX,
          model: "model-b",
          options: [{ id: "permissionMode", value: "bypass" }],
        },
        "approval-required",
        {
          instanceId: CODEX,
          model: "model-a",
          options: [{ id: "permissionMode", value: "bypass" }],
        },
      );
      expect(preservedHeld.model).toBe("model-b");
    }),
  );

  it.effect("evaluates hybrid subscription lease expiry by turn count and idle time", () =>
    Effect.sync(() => {
      const base = {
        role: "worker" as const,
        status: "active" as const,
        receivesUserMessages: false,
      };
      const untilAt = "2027-01-02T16:25:00.000Z";
      const before = Date.parse("2027-01-02T16:24:59.000Z");
      const after = Date.parse("2027-01-02T16:25:01.000Z");
      expect(
        isRunnerSubscribed(
          { ...base, subscribedUntilTurn: 5, subscribedUntilAt: untilAt },
          5,
          before,
        ),
      ).toBe(true);
      expect(
        isRunnerSubscribed(
          { ...base, subscribedUntilTurn: 5, subscribedUntilAt: untilAt },
          6,
          before,
        ),
      ).toBe(false);
      expect(
        isRunnerSubscribed(
          { ...base, subscribedUntilTurn: 5, subscribedUntilAt: untilAt },
          4,
          after,
        ),
      ).toBe(false);
      expect(
        isRunnerSubscribed(
          {
            ...base,
            receivesUserMessages: true,
            subscribedUntilTurn: null,
            subscribedUntilAt: null,
          },
          999,
          after,
        ),
      ).toBe(true);
      expect(
        isRunnerSubscribed(
          {
            ...base,
            status: "removed",
            receivesUserMessages: true,
            subscribedUntilTurn: 99,
            subscribedUntilAt: untilAt,
          },
          1,
          before,
        ),
      ).toBe(false);
    }),
  );

  it.live(
    "lets runners manage subscription leases, ignores preliminary voice clips in turn counts, and renews on speech",
    () =>
      Effect.gen(function* () {
        const {
          runners,
          create,
          given,
          ends,
          waiting,
          tells,
          userSays,
          command,
          runner: docs,
        } = yield* withRunner("docs");
        const api = yield* create("api");
        yield* given(api);
        yield* ends(docs, "[SILENT]");
        yield* ends(api, "[SILENT]");

        // Validation guards.
        expect((yield* runners.update({ callerThreadId: docs }).pipe(Effect.flip)).refused).toBe(
          true,
        );
        expect(
          (yield* runners
            .update({ callerThreadId: docs, subscribed: false, turns: 2 })
            .pipe(Effect.flip)).refused,
        ).toBe(true);
        expect(
          (yield* runners
            .update({ callerThreadId: MAIN, name: "main", subscribed: false })
            .pipe(Effect.flip)).refused,
        ).toBe(true);

        // Failing model validation must not partially apply subscription changes.
        const atomicRefusal = yield* runners
          .update({
            callerThreadId: MAIN,
            name: "docs",
            modelSelection: { instanceId: DISABLED_FOR_PROJECT, model: "claude-x" },
            subscribed: true,
            turns: 2,
          })
          .pipe(Effect.flip);
        expect(atomicRefusal.refused).toBe(true);
        const boardBefore = yield* runners.board({ callerThreadId: MAIN });
        expect(boardBefore.runners.find(({ name }) => name === "docs")?.receivesUserMessages).toBe(
          false,
        );

        // Both runners subscribe concurrently with different turn leases.
        yield* runners.update({ callerThreadId: docs, subscribed: true, turns: 3 });
        yield* runners.update({ callerThreadId: api, subscribed: true, turns: 1 });

        // Preliminary live-voice clip reaches both without advancing the turn counter.
        yield* command(
          Thread.send(MAIN, "Hold on, let me think...", {
            context: {
              version: 1,
              records: [createLiveVoiceContextRecord({ chunkRole: "preliminary" })],
            },
          }),
        );
        yield* given(MAIN);
        expect((yield* given(docs)).text).toContain("Hold on, let me think...");
        expect((yield* given(api)).text).toContain("Hold on, let me think...");
        yield* ends(MAIN, "[SILENT]");
        yield* ends(docs, "[SILENT]");
        yield* ends(api, "[SILENT]");

        // Complete turn 1 reaches both docs (3-turn lease) and api (1-turn lease).
        yield* userSays("First complete turn.");
        yield* given(MAIN);
        expect((yield* given(docs)).text).toContain("First complete turn.");
        expect((yield* given(api)).text).toContain("First complete turn.");
        yield* ends(MAIN, "[SILENT]");
        yield* ends(docs, "[SILENT]");
        yield* ends(api, "[SILENT]");

        // Complete turn 2: api's 1-turn lease has expired; docs still receives it.
        yield* userSays("Second complete turn.");
        yield* given(MAIN);
        expect((yield* given(docs)).text).toContain("Second complete turn.");
        expect(yield* waiting(api)).toBe(0);
        yield* ends(MAIN, "[SILENT]");
        yield* ends(docs, "[SILENT]");

        const boardMid = yield* runners.board({ callerThreadId: MAIN });
        expect(boardMid.runners.find(({ name }) => name === "api")?.receivesUserMessages).toBe(
          false,
        );
        expect(boardMid.runners.find(({ name }) => name === "docs")?.receivesUserMessages).toBe(
          true,
        );

        // docs unsubscribes early (and saying goodbye does not re-subscribe it);
        // api speaks to the user and renews its lease.
        yield* runners.update({ callerThreadId: docs, subscribed: false });
        yield* runners.post({ callerThreadId: MAIN, text: "Wrap up?", mentions: ["docs"] });
        yield* given(docs);
        yield* tells(docs, "Docs done.");
        yield* ends(docs, "[SILENT]");
        yield* runners.post({ callerThreadId: MAIN, text: "Status?", mentions: ["api"] });
        yield* given(api);
        yield* tells(api, "API is ready.");
        yield* ends(api, "[SILENT]");

        // Complete turn 3: docs stays unsubscribed; api receives it thanks to speaking renewal.
        yield* userSays("Third complete turn.");
        yield* given(MAIN);
        expect((yield* given(api)).text).toContain("Third complete turn.");
        expect(yield* waiting(docs)).toBe(0);
      }).pipe(Effect.scoped),
  );
});
