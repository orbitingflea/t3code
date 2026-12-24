<<<<<<< 5a9ffde54884725570d6c14dabac25a1b308da9d
=======
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
>>>>>>> 6994b011d2
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export type CodexSteerUpdate = Extract<
  ProviderAdapter.ProviderAdapterEvent,
  { readonly type: "steer.updated" }
>;

export interface CodexSteerState {
  // Stop can drop a steer after acknowledgement. Only its recorded user message proves delivery.
  pendingSteers?: Map<
    string,
    {
      readonly update: CodexSteerUpdate;
      readonly message: ProviderAdapter.ProviderAdapterTurnMessage;
    }
  >;
  lastRecordedSteer?: ProviderAdapter.ProviderAdapterTurnMessage;
}

export function recordCodexSteers(
  context: CodexSteerState,
  clientId: string | null | undefined,
): ReadonlyArray<CodexSteerUpdate> {
  if (clientId == null) return [];
  const steer = context.pendingSteers?.get(clientId);
<<<<<<< 5a9ffde54884725570d6c14dabac25a1b308da9d
  if (steer === undefined) return [];
  context.pendingSteers?.delete(clientId);
  context.lastRecordedSteer = steer.message;
  return [{ ...steer.update, status: "completed", atPromptStart: true }];
=======
  if (steer !== undefined) {
    context.pendingSteers?.delete(clientId);
    // Codex reads a finished task's notice mid-turn, but the user's prompt still drives Tab suggestions.
    if (steer.message.delegatedCompletion === undefined) context.lastRecordedSteer = steer.message;
    return [{ ...steer.update, status: "completed", atPromptStart: true }];
  }
  // Both item/started and item/completed can report this prompt. A subagent shares its parent's input.
  const { message, threadId, runId } = context.input;
  if (
    context.subagent !== null ||
    context.carriedSteersRecorded ||
    message.carriedSteerMessageIds === undefined ||
    clientId !== message.messageId
  )
    return [];
  context.carriedSteersRecorded = true;
  return message.carriedSteerMessageIds.map((messageId) => ({
    type: "steer.updated",
    driver: ProviderDriverKind.make("codex"),
    threadId,
    runId,
    messageId,
    status: "completed",
  }));
>>>>>>> 6994b011d2
}
