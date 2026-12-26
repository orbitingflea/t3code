import { SessionViewMode } from "@t3tools/contracts/fork/sessionViews";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Flag from "effect/cli/Flag";

import type { SessionViewOutput } from "./sessionViewReader.ts";

export const threadShowForkFlags = {
  view: Flag.Literals("view", SessionViewMode.literals).pipe(
    Flag.withDescription("Timeline view: messages, trace, or activity."),
    Flag.optional,
  ),
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("Read the entire thread instead of only the latest items."),
    Flag.withDefault(false),
  ),
  afterPosition: Flag.Int("after-position").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1))),
    Flag.withDescription("Read items strictly after this timeline position (-1 reads from start)."),
    Flag.optional,
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    Flag.withDescription("Maximum number of forward items to read with --after-position."),
    Flag.optional,
  ),
  itemId: Flag.String("item-id").pipe(
    Flag.withDescription("Read a single timeline item by itemId."),
    Flag.optional,
  ),
  runId: Flag.String("run-id").pipe(
    Flag.withDescription("Read only timeline items belonging to this runId."),
    Flag.optional,
  ),
  environment: Flag.String("environment").pipe(
    Flag.withDescription("Linked environment id to read the thread from."),
    Flag.optional,
  ),
};

export function threadShowForkFlagError(flags: {
  readonly all: boolean;
  readonly afterPosition: Option.Option<number>;
  readonly limit: Option.Option<number>;
  readonly itemId: string | undefined;
  readonly runId: string | undefined;
}): string | null {
  if (
    flags.itemId !== undefined &&
    (flags.all || Option.isSome(flags.afterPosition) || flags.runId !== undefined)
  ) {
    return "--item-id cannot be combined with --all, --after-position, or --run-id.";
  }
  if (Option.isSome(flags.limit)) {
    if (flags.all || flags.itemId !== undefined) {
      return "--limit cannot be combined with --all or --item-id.";
    }
    if (Option.isNone(flags.afterPosition)) {
      return "--limit requires --after-position.";
    }
  }
  if (flags.all && Option.isSome(flags.afterPosition)) {
    return "--all cannot be combined with --after-position.";
  }
  return null;
}

export function usesSessionViewMode(flags: {
  readonly view: Option.Option<SessionViewMode>;
  readonly all: boolean;
  readonly afterPosition: Option.Option<number>;
  readonly itemId: Option.Option<string>;
  readonly runId: Option.Option<string>;
  readonly environment: Option.Option<string>;
}): boolean {
  return (
    Option.isSome(flags.view) ||
    flags.all ||
    Option.isSome(flags.afterPosition) ||
    Option.isSome(flags.itemId) ||
    Option.isSome(flags.runId) ||
    Option.isSome(flags.environment)
  );
}

export const printThreadShowViewText = Effect.fn("cli.threadShow.printViewText")(function* (
  output: SessionViewOutput,
) {
  const { thread, error, items } = output;
  yield* Console.log(thread.title);
  yield* Console.log(
    [thread.threadId, thread.status, `${thread.providerInstanceId}/${thread.model}`].join("  "),
  );
  if (thread.worktreePath !== null) {
    yield* Console.log(`${thread.branch ?? "(no branch)"}  ${thread.worktreePath}`);
  }
  if (thread.pendingRequestCount > 0) {
    yield* Console.log(`Waiting for ${thread.pendingRequestCount} answer(s).`);
  }
  if (error !== null) {
    yield* Console.log(`Error: ${error}`);
  }
  for (const item of items) {
    const label = item.toolName !== null ? `${item.kind}:${item.toolName}` : item.kind;
    yield* Console.log(`\n[${label}]\n${item.text}`);
  }
});
