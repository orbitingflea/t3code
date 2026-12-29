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
  recordedSteerIds?: Set<string>;
  lastRecordedSteer?: ProviderAdapter.ProviderAdapterTurnMessage;
}

export function recordCodexSteers(
  context: CodexSteerState,
  clientId: string | null | undefined,
): ReadonlyArray<CodexSteerUpdate> {
  if (clientId == null) return [];
  const steer = context.pendingSteers?.get(clientId);
  if (steer === undefined) return [];
  context.pendingSteers?.delete(clientId);
  (context.recordedSteerIds ??= new Set()).add(clientId);
  // Codex reads a finished task's notice mid-turn, but the user's prompt still drives Tab suggestions.
  if (steer.message.delegatedCompletion === undefined) context.lastRecordedSteer = steer.message;
  return [{ ...steer.update, status: "completed", atPromptStart: true }];
}
