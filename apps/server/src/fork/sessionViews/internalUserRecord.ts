import {
  idleCompactionOf,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2IdleCompaction,
} from "@t3tools/contracts/orchestrationV2";
import { isSilentTriggerMessageId } from "@t3tools/contracts/fork/threadSendOptions";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";

export interface InternalUserRecordFields {
  readonly id: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  readonly createdBy?: OrchestrationV2Actor | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly idleCompaction?: OrchestrationV2IdleCompaction | undefined;
  readonly senderThreadId?: ThreadId | undefined;
  readonly scheduledTaskId?: ScheduledTaskId | undefined;
  readonly delegatedCompletion?: unknown;
  readonly notification?: unknown;
}

export function isHiddenInternalUserRecord(record: InternalUserRecordFields): boolean {
  if (isSilentTriggerMessageId(record.id)) return true;
  if (record.idleCompaction != null) return true;
  if (
    idleCompactionOf({
      id: record.id,
      role: "user",
      text: record.text,
      attachments: record.attachments ?? [],
      createdBy: record.createdBy ?? "user",
      creationSource: record.creationSource ?? "web",
    }) !== undefined
  ) {
    return true;
  }
  if (record.senderThreadId != null) return true;
  if (record.scheduledTaskId != null) return true;
  if (record.delegatedCompletion != null) return true;
  if (record.notification != null) return true;
  if (record.createdBy === "system") return true;
  if (record.createdBy === "agent") return true;
  return false;
}
