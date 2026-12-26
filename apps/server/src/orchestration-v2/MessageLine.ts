import type { MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { type Line, type LineEvent, type LineReply, step } from "@t3tools/message-line";
import { extractLiveVoiceContext } from "@t3tools/shared/fork/liveVoicePrompt";
import type * as DateTime from "effect/DateTime";

import { isUnreadSteer } from "./NotificationMailbox.ts";

type QueueRows = Pick<OrchestrationV2ThreadProjection, "runs" | "messages">;

/**
 * A thread's messages on their way to the agent. `live` is the one line they are delivered from;
 * `paused` holds queued messages that wait for a person or a pull request read, in the same order.
 */
export interface ThreadLine {
  readonly live: Line;
  readonly paused: Line;
}

const EMPTY_LINE: Line = { handed: [], flight: null, now: [], later: [] };

export function isAutomaticMessage(
  message:
    | Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">
    | undefined,
): boolean {
  return message?.delegatedCompletion !== undefined || message?.notification !== undefined;
}

/** `linePlaces` stores positions in the line's order, so sorting by them reads the line back. */
export function queuedRunsInDeliveryOrder(
  rows: Pick<OrchestrationV2ThreadProjection, "runs">,
): ReadonlyArray<OrchestrationV2Run> {
  return rows.runs
    .filter((run) => run.status === "queued")
    .toSorted(
      (left, right) =>
        Number(right.deliverNow === true) - Number(left.deliverNow === true) ||
        (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
        left.ordinal - right.ordinal,
    );
}

/**
 * The queued runs that carry this message, in delivery order. A spoken message sent in parts is one
 * message here, so none of its parts is delivered ahead of an earlier one.
 */
export function queuedRunsOfMessage(
  rows: QueueRows,
  message: Pick<OrchestrationV2ConversationMessage, "id" | "context">,
): ReadonlyArray<OrchestrationV2Run> {
  const utteranceId = extractLiveVoiceContext(message.context)?.utteranceId;
  return queuedRunsInDeliveryOrder(rows).filter(
    (run) =>
      run.userMessageId === message.id ||
      (utteranceId !== undefined &&
        extractLiveVoiceContext(
          rows.messages.find((candidate) => candidate.id === run.userMessageId)?.context,
        )?.utteranceId === utteranceId),
  );
}

export function readLine(
  rows: Pick<OrchestrationV2ThreadProjection, "runs">,
  options: {
    /** The message of the thread's unsettled steer. */
    readonly flight?: MessageId | undefined;
    readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly turnItemMessageIds?: ReadonlyMap<TurnItemId, MessageId>;
    readonly isPaused: (run: OrchestrationV2Run) => boolean;
  },
): ThreadLine {
  const queued = queuedRunsInDeliveryOrder(rows);
  const waiting = new Set(queued.map((run) => run.userMessageId));
  // A declined steer is queued again before its delivery settles.
  const flight =
    options.flight === undefined || waiting.has(options.flight) ? null : options.flight;
  const handed = (options.turnItems ?? [])
    .filter(isUnreadSteer)
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .map((item) =>
      item.type === "user_message"
        ? item.messageId
        : (options.turnItemMessageIds?.get(item.id) ?? item.id),
    )
    .filter((id) => id !== flight && !waiting.has(id as MessageId));
  const section = (paused: boolean, deliverNow: boolean) =>
    queued
      .filter((run) => options.isPaused(run) === paused && (run.deliverNow === true) === deliverNow)
      .map((run) => run.userMessageId);
  return {
    live: { handed, flight, now: section(false, true), later: section(false, false) },
    paused: { ...EMPTY_LINE, now: section(true, true), later: section(true, false) },
  };
}

export function applyToLine(line: Line, ...events: ReadonlyArray<LineEvent>): Line {
  return events.reduce((current, event) => step(current, event).line, line);
}

/** What the line answers when a running turn can take a message, or when a turn can start. */
export function nextInLine(line: Line, type: "steer" | "start"): LineReply {
  return step(line, { type }).reply;
}

/** Sends the paused messages to the live line in their order, each as the kind it was sent. */
export function releaseToLine(
  { live, paused }: ThreadLine,
  releases: (messageId: string) => boolean = () => true,
): ThreadLine {
  const now = paused.now.filter(releases);
  const later = paused.later.filter(releases);
  return {
    live: applyToLine(
      live,
      ...now.map((id) => ({ type: "send-now", id }) as const),
      ...later.map((id) => ({ type: "send-later", id }) as const),
    ),
    paused: applyToLine(
      paused,
      ...[...now, ...later].map((id) => ({ type: "remove", id }) as const),
    ),
  };
}

/** Send now: these messages go behind the messages that already go in as soon as they can. */
export function promoteInLine(line: ThreadLine, messageIds: ReadonlyArray<MessageId>): ThreadLine {
  const released = releaseToLine(line, (id) => messageIds.includes(id as MessageId));
  return {
    ...released,
    live: applyToLine(released.live, ...messageIds.map((id) => ({ type: "promote", id }) as const)),
  };
}

/** Puts messages that need a turn of their own first among those. */
export function moveToNextTurn(line: ThreadLine, messageIds: ReadonlyArray<MessageId>): ThreadLine {
  const { live, paused } = releaseToLine(line, (id) => messageIds.includes(id as MessageId));
  const moving = messageIds.filter((id) => live.later.includes(id));
  const before = live.later.find((id) => !moving.includes(id as MessageId)) ?? null;
  return {
    paused,
    live: applyToLine(live, ...moving.map((id) => ({ type: "move", id, before }) as const)),
  };
}

/** Puts a message that needs a turn of its own first among those, whatever it was before. */
export function firstInNextTurn(line: Line, messageId: MessageId): Line {
  const others = applyToLine(line, { type: "remove", id: messageId });
  return applyToLine(
    others,
    { type: "send-later", id: messageId },
    { type: "move", id: messageId, before: others.later[0] ?? null },
  );
}

/** A turn declined or never read this message, so it goes back to the front of the line. */
export function returnToFront(line: Line, messageId: MessageId): Line {
  const returned = applyToLine(
    { ...line, flight: messageId, handed: line.handed.filter((id) => id !== messageId) },
    { type: "refused", id: messageId },
  );
  return { ...returned, flight: line.flight === messageId ? null : line.flight };
}

export interface LinePlace {
  readonly deliverNow: boolean;
  readonly queuePosition: number;
}

/** The place to store for every queued message, so that `readLine` reads this line back. */
export function linePlaces(
  rows: Pick<OrchestrationV2ThreadProjection, "runs">,
  { live, paused }: ThreadLine,
): ReadonlyMap<string, LinePlace> {
  const stored = new Map(
    rows.runs.flatMap((run) =>
      run.status === "queued"
        ? [[String(run.userMessageId), run.queuePosition ?? run.ordinal]]
        : [],
    ),
  );
  const places = new Map<string, LinePlace>();
  let queuePosition = 0;
  for (const [deliverNow, ids] of [
    [true, [...live.now, ...paused.now]],
    [false, [...live.later, ...paused.later]],
  ] as const) {
    for (const id of ids) {
      queuePosition = Math.max(queuePosition + 1, stored.get(id) ?? 0);
      places.set(id, { deliverNow, queuePosition });
    }
  }
  return places;
}

/** Stores this line: updates every queued run whose place differs from its place here. */
export function queueUpdates(
  rows: Pick<OrchestrationV2ThreadProjection, "runs">,
  line: ThreadLine,
  occurredAt: DateTime.Utc,
  explicitSteerIds?: ReadonlySet<string>,
) {
  const places = linePlaces(rows, line);
  const live = new Set([...line.live.now, ...line.live.later]);
  return queuedRunsInDeliveryOrder(rows).flatMap((run) => {
    const place = places.get(run.userMessageId);
    if (place === undefined) return [];
    const released = run.queueHeld === true && live.has(run.userMessageId);
    const explicitSteer =
      place.deliverNow &&
      (run.explicitSteer === true || explicitSteerIds?.has(run.userMessageId) === true);
    if (
      !released &&
      place.queuePosition === run.queuePosition &&
      place.deliverNow === (run.deliverNow === true) &&
      explicitSteer === (run.explicitSteer === true)
    ) {
      return [];
    }
    const { deliverNow: _, explicitSteer: _explicitSteer, ...rest } = run;
    return [
      {
        type: "run.updated" as const,
        threadId: run.threadId,
        runId: run.id,
        ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt,
        payload: {
          ...rest,
          ...(place.deliverNow ? { deliverNow: true as const } : {}),
          ...(explicitSteer ? { explicitSteer: true as const } : {}),
          ...(released ? { queueHeld: false } : {}),
          queuePosition: place.queuePosition,
        },
      },
    ];
  });
}

/** Whether a command can let the thread's next message go. */
export function changesLine(
  command: OrchestrationV2ServerCommand,
): command is Extract<OrchestrationV2ServerCommand, { readonly threadId: ThreadId }> {
  switch (command.type) {
    case "message.dispatch":
    case "queued-message.promote-to-steer":
    case "queued-run.start":
    case "queue.resume":
    case "queued-run.reorder":
    case "queued-run.cancel":
    case "queued-run.edit":
    case "runtime-request.respond":
    case "thread.user-input.dismiss":
    case "thread.runtime-mode.set":
    case "thread.pull-request.watch":
    case "thread.pull-request.unlink":
    case "thread.pull-request-watch.sync":
      return true;
    case "thread.handoff.update":
      return (
        command.expected === "pending" &&
        (command.handoff === null || command.handoff.state === "failed")
      );
    default:
      return false;
  }
}
