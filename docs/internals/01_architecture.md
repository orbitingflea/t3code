# Architecture

Run work on the environment that owns it, even when desktop bundles a local server.
Never redirect a settings write to another host. **All environments** edits currently
connected hosts once. Client preferences stay local.

## Durable intent and side effects

- Acknowledgement means [intent committed](../../apps/server/src/orchestration-v2/EventSink.ts).
  Commit events, projections, receipts and outbox together. Notify after commit.
  Keep I/O outside decisions except short local checks needed to accept a command.
- [Workers](../../apps/server/src/orchestration-v2/EffectWorker.ts) preserve per-thread ordering
  across lanes. A hung provider must not block Stop or cleanup. Retire lost-process effects on restart.
- The bounded log cannot rebuild projections. Preserve them and keep old events decodable across upgrades.
  [Step retention](../../apps/server/src/orchestration-v2/StepRetention.ts) can remove steps and
  execution nodes silently. Persist lasting output in messages, attachments or `inline_work_output`.

## Turn completion and checkpoints

Provider duration and activity end with the provider turn. Until its checkpoint commits,
readers show capture pending and commands wait behind it. Keep checkpoints off the user's branch.
Reject unsupported conversation rollback before touching files. Only the server decides settlement.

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

In a voice call, the fast agent can answer a message that the thread's own agent has not read.
"Unread" then no longer means "unanswered", so two rules keep the answer under its message. The
fast agent's reply names the message item as its parent, and when that item moves, the event sink
moves the reply after it in the same transaction. A message that both agents get has
`shownWhileQueued`: while its run is queued it stands in the transcript, not in the queue box,
because that box is below the transcript and an answer would stand above its question.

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

Isolate potentially blocking native calls in workers or children with deadlines.
Load native modules dynamically in Electron main. Only launch-critical work belongs before the first window.
