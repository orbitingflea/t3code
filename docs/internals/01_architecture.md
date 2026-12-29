# Architecture

T3 Code keeps execution in the environment that owns the workspace. Web, desktop, and mobile
clients control it over authenticated RPC. A remote client must never substitute its own filesystem,
provider credentials, or machine state for the environment's. The desktop app bundles a server,
but its renderer follows the same boundary.

## Ownership boundaries

- **Server (`apps/server`).** Owns provider processes, terminals, Git, checkpoints, durable state,
  and project files.
- **Client runtime (`packages/client-runtime`).** Owns shared connection management and domain
  state across web, desktop, and mobile so reconnect and multi-environment behavior do not diverge.
  Clients supply platform services and UI. See [connection runtime](./09_connection-runtime.md) and
  [remote environments](./05_remote.md).
- **Contracts (`packages/contracts`).** The typed wire boundary between independently versioned
  clients and servers. Subscriptions send only the state a client needs. Authentication of a socket
  does not authorize every method on it; see [environment auth](./04_environment-auth.md).
- **Providers (`packages/provider-*`).** Provider-specific protocols and quirks stay behind an
  adapter. Orchestration and clients read capabilities, never provider names. See
  [providers](./03_providers.md).

## Settings ownership

Client preferences live in the current client; environment defaults and project overrides live on
their owning server. An unavailable settings target must never fall back to another environment.
**All environments** is an explicit bulk edit of currently connected servers, not a durable global
default or sync promise.

## Durable intent and side effects

Orchestration state is decided as events, and persisted projections are the source of truth once
applied. The [orchestrator](../../apps/server/src/orchestration-v2/Orchestrator.ts) serializes
commands and decides events from current state.
[EventSink](../../apps/server/src/orchestration-v2/EventSink.ts) commits events, persisted
projections, command receipts, and outbox effects in one database transaction, then notifies
subscribers.

The [effect worker](../../apps/server/src/orchestration-v2/EffectWorker.ts) runs side effects after
commit and feeds results back as commands. A command acknowledgement therefore means intent
committed, not that provider, checkpoint, or follow-up work finished. Never put external I/O in the
database transaction. Keep it out of command decisions too, except for short local file system reads
that decide whether to accept the command: moving a thread checks that the destination folder
exists, and a rewind that restores files resolves real paths to check that no other thread shares
the worktree. Effects tied to a lost provider process are retired on recovery rather than replayed.
Effects run in separate worker lanes by kind so a hung provider call cannot hold up a Stop or
cleanup, but one thread's effects still run in order across lanes.

The event log retains only a bounded replay window, so projections cannot be rebuilt from scratch
from the log. Retained events must remain decodable across upgrades: schema changes affect stored
history at startup, not just live RPC traffic.

Projected steps (tool calls, their output, reasoning) are not permanent either. Where the Labs
setting `deleteOldToolCalls` is on,
[step retention](../../apps/server/src/orchestration-v2/StepRetention.ts) deletes them in the
background, without an event: the text a person or a later provider needs is in the messages. A
feature must not depend on an old step or its output, and a reader must not treat a missing one as
an error. Output that has to last belongs in a message, an attachment, or a row flagged
`inline_work_output`. The same pass drops a finished step's execution node, because it repeats the
step's item, so follow a step to its attempt through the item.

## Turn completion and checkpoints

A provider turn ending and follow-up work settling (checkpoints, diffs, PR sync) are separate
milestones. Late finalization must not keep the client showing provider work as active or extend
recorded provider duration.

A run is `completed` when its provider turn ends; the turn-end checkpoint is captured afterwards as
an outbox effect, ordered behind the thread's earlier effects. Until that capture commits, readers treat the missing
checkpoint as pending, and command decisions still see the run as `waiting`, so steers, queued
turns, rollback and restore line up behind the capture.

Checkpoints use hidden Git refs so workspace snapshots never add commits to the user's branch.
Reverting a checkpoint must coordinate workspace state with the provider conversation: if the
provider cannot roll back its conversation, reject the revert before touching the filesystem.

Thread settlement is server-owned. Clients render persisted settlement state rather than deriving it
from local clocks or PR caches.

## Message order

A thread has one line of messages, and only its head is delivered. A message is `now` (it joins the
running turn as soon as that turn can take it) or `later` (it needs a turn of its own). Every `now`
message goes before every `later` one. Compaction, a starting turn or a slow provider make the head
wait and so block everything behind it; they never change what a message is. Delivering a later
message "because it can go in already" is how a split spoken message once arrived without its start.

The rules live in [`packages/message-line`](../../packages/message-line/src/index.ts): written in
Rattle, proved there against a plain queue (linearizable, in order, nothing lost or sent twice, and
nothing stuck once the turn is over), and compiled to WebAssembly. To change a rule, change its
contract and proof with it, run `scripts/rattle/prove.sh packages/message-line`, then
`packages/message-line/scripts/build.sh`.
Never add a second way to queue, steer, promote, reorder or retry beside it:
[`MessageLine.ts`](../../apps/server/src/orchestration-v2/MessageLine.ts) reads the line from the
thread's runs, applies one step, and writes the places back in the same commit.

The proof assumes these facts from outside our code:

- A provider's answer to a steer is true: accepted, declined or read means just that.
- An agent reads what it was given in the order it was given.
- A session that sends steer receipts says so with `reportsSteerAcceptance`. A session that sends
  them without saying so can get a message twice that it already read.
- The Rattle to WebAssembly translator and the JavaScript engine are right.

These are our own duties, which the proof does not cover: reading and writing the line faithfully,
handling one command at a time per thread, committing the new line together with its effects, and
telling the line that a turn ended. That last duty is what keeps a thread alive: a message that was
given to a turn blocks everything behind it, and a turn can end without ever answering for it.

A message that was given to a turn is unread until the provider takes it, or reports it read if the
session sends steer receipts.
[`rattle/steer`](../../packages/message-line/rattle/steer/src/lib.rt) decides what becomes of it for
every answer, silence included, and proves that the decision always comes once the turn is over and
that exactly one place then sends an unread message again: the mailbox for a delegated completion,
the end of the run, or the effect worker. A provider has a few seconds after the end of a turn to
answer; then its silence counts as "not read". Never wait for a provider's answer without this
limit, and never mark a message read when it is only on its way.

## Transcript order

The screen shows an agent's messages in the order the agent has them: what it had read before it
wrote something stands above that, and messages that it has not read stand last. Hiding items keeps
that order. A message whose read time nobody can tell stays where it came: below what was on the
screen when it was sent, above everything written later. It moves last instead if something may
stand between its place and the moment when it went to the agent, if an earlier message has moved
below it, or if another unread message must move, so messages always keep their send order.

Some agents report when they read a message. Antigravity does not, so
[`packages/transcript-order`](../../packages/transcript-order/src/index.ts) works it out from the
steps that the agent reports. Like the message line, it is written in Rattle, proved, and compiled
to WebAssembly, and it changes the same way. It alone decides which messages are read and whether
unread ones move when the prompt ends. A message always moves last when it is read, so its stored
place matters only until then.

The [proofs](../../packages/transcript-order/rattle/transcript/proofs) cover how long messages wait,
which step can read them, and whether unread messages move at prompt end. A recount after a
withdrawal preserves the phase. Between steps the first remaining message can wake the agent,
even if a different message was due before the withdrawal.

The proof of full display order assumes that each new message stands below all earlier messages
that still wait. A late placeholder above another unread message falls outside that guarantee.
The proof for the part of the transcript above the unread messages allows any placeholder position.
Matching the agent's own transcript also needs accurate reports.

The proof assumes these facts from outside our code:

- A step reads exactly the messages sent before it began.
- The reports say when a step ends and which tools it called. The next step begins when those tools
  are done, or at once if messages wait. A step that starts for another reason is not reported, so a
  message sent early in it can stand above that step's reply.
- What the agent does reaches us before we send the next message. Reports carry no times, so a
  message that crosses a report on the way can stand one step too early.
- The Rattle to WebAssembly translator and the JavaScript engine are right.

The proof relies on T3 to interpret updates, report each dispatch, replay the surviving tickets
in send order after a withdrawal, and show unread messages last. The ACP adapter puts a pending
update in the provider event stream at dispatch, after earlier reports and before later output.
The ingestor places the steer after earlier output, even if its placeholder was already pending.
It moves any later pending steers with it in the same transaction. An interruption can requeue
those steers in stored order before the next dispatch arrives. A refusal returns a steer to
pending. A retry establishes a new position when it goes out.

## Voice delivery

A model that cannot hear gets a recording as text, so a turn waits for the transcripts of its own
message and of every earlier message that it sends again. Several places need the same answer: the
start of a turn, its handoffs, and the resume after a retry. When each had its own scan, a turn
could wait for a recording that it never sent, or send one that it had not waited for.
[`packages/voice-delivery`](../../packages/voice-delivery/src/index.ts) is the only place that
decides which earlier runs are sent again, whether their recordings let a turn start, and how a
transcription outcome changes a recording. It is written in Rattle, proved, and compiled to
WebAssembly, and it changes the same way as the message line.

These are our own duties, which the proof does not cover:

- An outcome names the attempt that it belongs to, so a late failure cannot end a newer attempt.
- A start never waits for a transcript while it holds the workspace. It lets go, waits, and starts
  over with a fresh look at every recording.
- Reading runs, attempts, provider turns and handoffs into the facts that the rules use.

## Desktop process isolation

Native capabilities that can crash or stall (such as accessibility or window-capture helpers) run in
isolated child processes or workers with deadlines. The Electron main process loads native modules
itself only through dynamic imports, never top-level ones, and anything it loads during startup can
delay or crash the launch. Keep that to short system calls startup needs, such as the Windows
registry reads through `ffi-rs` and `koffi` before the first window. Clerk's bridge also loads
`@clerk/electron-passkeys` there, before Electron is ready.

See the [glossary](./00_glossary.md) for shared terms and the
[development runbook](../operations/00_development.md) for setup and checks.
