import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import { rememberModelOptions } from "@t3tools/client-runtime/model-option-memory";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  modelSelectionsEqual,
  normalizeSelectionOptions,
  trimMessageText,
} from "@t3tools/shared/model";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { buildModelOptions, findModelOption } from "../features/modelPicker/modelOptions.ts";
import { armLiveActivityForLocalWork } from "../features/notifications/pushRegistration.ts";
import { m as mNow } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import {
  type DraftAttachment,
  draftAttachmentsAtom,
  draftImportsPending,
  moveDraftAttachments,
  readDraftAttachments,
  restoreDraftAttachments,
} from "./composerAttachments.ts";
import {
  appendComposerDraft,
  clearComposerDraft,
  type ComposerDraft,
  composerDraftsAtom,
  flushComposerDrafts,
  forgetNewChatTarget,
  readComposerDraft,
  restoreComposerDraft,
  setNewChatTarget,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { openNewThreadProject, resolveNewChatSeed } from "./newThreadProject.ts";
import { readPreferences, savePreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import {
  moveReviewComments,
  readPendingReviewComments,
  takeReviewComments,
  waitForReviewCommentsLoaded,
} from "./reviewComments.ts";
import {
  enqueueNewChat,
  pendingTasksAtom as queuedTasksAtom,
  startThreadOutbox,
  threadPendingMessageAtom,
} from "./threadOutbox.ts";
import {
  type ComposerSettings,
  composerSettingsAtom,
  environmentProjects,
  environmentThreadShells,
  projectHasThreadsAtom,
} from "./threads.ts";

/**
 * The new-thread draft, like apps/mobile's new-task flow: where it runs and on which branch. The
 * model and permissions sit in the composer settings of `threadId`, the id the thread is created
 * with, so the composer's model picker edits them as it does for a thread.
 */
export type NewChatDraft = {
  readonly explicitEnvironmentId?: EnvironmentId;
  /** Machines in visit order that may still hold unsent content until a project is picked. */
  readonly contentEnvironmentIds?: ReadonlyArray<EnvironmentId>;
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  /** null follows the project's default (`defaultThreadEnvMode`). */
  readonly workspaceMode: "local" | "worktree" | null;
  /** The new worktree's base branch; null takes the checkout's current branch. */
  readonly baseBranch: string | null;
  /** null follows the project's `newWorktreesStartFromOrigin`. */
  readonly startFromOrigin: boolean | null;
  /** Tracked repositories the new worktree takes, by path; null leaves the choice to the server. */
  readonly repositories: ReadonlyArray<string> | null;
  /** A pull request the thread starts from, in its own worktree at the PR's head. */
  readonly pullRequestReference?: string;
  /** `/captain` armed this draft: its thread starts as a captain. */
  readonly captain?: boolean;
  /** The group the thread joins; it stays when the draft moves to another project. */
  readonly group?: ThreadGroup;
};

const freshDraft = (previous?: NewChatDraft): NewChatDraft => ({
  threadId: ThreadId.make(randomUUID()),
  environmentId: previous?.environmentId ?? null,
  projectId: previous?.projectId ?? null,
  workspaceMode: null,
  baseBranch: null,
  startFromOrigin: null,
  repositories: null,
});

/** Points the draft at another project; its branch and repository picks belonged to the old one. */
export function selectNewChatProject(environmentId: EnvironmentId, projectId: ProjectId): void {
<<<<<<< 24ccfda168be1ea79f64ba76086092e855b00c34
  const current = appAtomRegistry.get(newChatDraftAtom);
  if (current === null) {
    beginNewChat();
    updateNewChat({ environmentId, projectId, baseBranch: null, repositories: null });
    return;
  }
  retargetNewChatDraft({
    draft: current,
    toEnvironmentId: environmentId,
    toProjectId: projectId,
    patch: { baseBranch: null, repositories: null },
  });
}

export function switchNewChatEnvironmentWithoutProject(input: {
  readonly draft: NewChatDraft;
  readonly fromEnvironmentId: EnvironmentId | null;
  readonly toEnvironmentId: EnvironmentId;
}): void {
  const { draft, fromEnvironmentId, toEnvironmentId } = input;
  const existing = draft.contentEnvironmentIds ?? [];
  const contentEnvironmentIds =
    fromEnvironmentId !== null && !existing.includes(fromEnvironmentId)
      ? [...existing, fromEnvironmentId]
      : existing;
  updateNewChat({
    explicitEnvironmentId: toEnvironmentId,
    environmentId: toEnvironmentId,
    projectId: null,
    baseBranch: null,
    repositories: null,
    ...(contentEnvironmentIds.length > 0 ? { contentEnvironmentIds } : {}),
  });
=======
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft?.environmentId === environmentId && draft.projectId === projectId) return;
  if (draft === null) beginNewChat();
  updateNewChat({ environmentId, projectId, baseBranch: null, repositories: null });
>>>>>>> b2684207678c51b19b4ff61805a99ffd8520a620
}

/** Clears a removed project from the draft, unless the draft has since moved to another one. */
export function leaveNewChatProject(environmentId: EnvironmentId, projectId: ProjectId): void {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft?.environmentId !== environmentId || draft.projectId !== projectId) return;
  updateNewChat({ projectId: null, baseBranch: null, repositories: null });
}

export const newChatDraftAtom = Atom.make<NewChatDraft | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:new-chat-draft"),
);

function newChatTitle(text: string, attachments: ReadonlyArray<DraftAttachment>) {
  return deriveThreadTitleSeed(
    {
      text,
      attachments: attachments.map((attachment) => ({
        type: attachment.kind === "image" ? "image" : "file",
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      })),
    },
    mNow,
  );
}

const creationStartedAtom = Atom.family(({ environmentId, threadId }: ScopedThreadRef) =>
  Atom.make(
    (get) =>
      get(threadPendingMessageAtom(`${environmentId}:${threadId}`)) !== null ||
      get(environmentThreadShells.threadShellAtom({ environmentId, threadId })) !== null,
  ),
);

/** Whether the draft's first message was sent, so its thread exists or is being created. */
export const newChatStarted = (ref: ScopedThreadRef) =>
  appAtomRegistry.get(creationStartedAtom(ref));

const unsentNewChatsReadyAtom = Atom.make(false).pipe(Atom.keepAlive);
export const newChatReadyAtom = Atom.family((key: string) =>
  Atom.make(
    (get) => get(unsentNewChatsReadyAtom) || !get(composerDraftsAtom)[key]?.newChatFromCache,
  ),
);

/** `activeDraftKey` is the composer key of the draft open beside the list, which it leaves out. */
export const pendingTasksAtom = Atom.family((activeDraftKey: string | undefined) => {
  const saved = Atom.map(composerDraftsAtom, (drafts) =>
    Object.values(drafts).filter(
      ({ newChat }) => newChat && `${newChat.environmentId}:${newChat.threadId}` !== activeDraftKey,
    ),
  ).pipe(
    Atom.withEquality<ReadonlyArray<ComposerDraft>>(
      (a, b) => a.length === b.length && a.every((draft, i) => draft === b[i]),
    ),
  );
  return Atom.make((get) => {
    const drafts = get(saved).flatMap(({ text, newChat }) => {
      if (!newChat) return [];
      const draftKey = `${newChat.environmentId}:${newChat.threadId}`;
      if (!get(newChatReadyAtom(draftKey)) || get(creationStartedAtom(newChat))) return [];
      const attachments = get(draftAttachmentsAtom(draftKey));
      if (text.trim() === "" && attachments.length === 0) return [];
      return [
        {
          key: `draft-task:${draftKey}`,
          draftKey,
          draft: newChat,
          environmentId: newChat.environmentId,
          projectId: newChat.projectId,
          branch: newChat.workspaceMode === "local" ? null : newChat.baseBranch,
          title: newChatTitle(text, attachments),
        },
      ];
    });
    return [...drafts.reverse(), ...get(queuedTasksAtom)];
  });
});

export type PendingTask = Atom.Type<ReturnType<typeof pendingTasksAtom>>[number];

let threadFilesRestored = false;

// An existing thread's unsent files, once: a later pass would bring back files a send has taken.
function restoreThreadDraftFiles() {
  if (threadFilesRestored) return;
  threadFilesRestored = true;
  for (const [key, { files, newChat }] of Object.entries(appAtomRegistry.get(composerDraftsAtom))) {
    if (files && !newChat && readDraftAttachments(key).length === 0) {
      restoreDraftAttachments(key, files.environmentId, files.attachments);
    }
  }
}

/** Gives each unsent new chat back the model, permissions and files it was saved with. */
export async function restoreUnsentNewChats(): Promise<void> {
  const [outboxReady] = await Promise.all([
    startThreadOutbox(),
    // With the drafts' text, so a thread's draft is never shown without its files.
    waitForComposerDraftsLoaded().then(restoreThreadDraftFiles),
    waitForReviewCommentsLoaded(),
  ]);
  if (!outboxReady || appAtomRegistry.get(unsentNewChatsReadyAtom)) return;
  const drafts = appAtomRegistry.get(composerDraftsAtom);
  for (const [key, { text, newChat, newChatPicks, newChatFromCache }] of Object.entries(drafts)) {
    if (!newChatFromCache || !newChat) continue;
    if (appAtomRegistry.get(creationStartedAtom(newChat))) {
      forgetNewChatTarget(key);
      // A kill during the send can leave its text here too; anything else is a follow-up.
      if (appAtomRegistry.get(threadPendingMessageAtom(key))?.text === trimMessageText(text)) {
        clearComposerDraft(key);
      }
      continue;
    }
    if (!newChatPicks) continue;
    const { attachments, ...picks } = newChatPicks;
    // A composer opened before the file was read keeps what was picked in it since.
    const settings = composerSettingsAtom(newChat);
    if (Object.keys(appAtomRegistry.get(settings)).length === 0) {
      appAtomRegistry.set(settings, picks);
    }
    if (readDraftAttachments(key).length === 0) {
      restoreDraftAttachments(key, newChat.environmentId, attachments);
    }
  }
  appAtomRegistry.set(unsentNewChatsReadyAtom, true);
}

const sending = new Map<ThreadId, Promise<unknown>>();

/** Marks the draft as sending until `run` (handoff, navigation and reset) settles. */
export function sendNewChat<T>(threadId: ThreadId, run: () => Promise<T>): Promise<T> {
  draftMutationGeneration += 1;
  const pending: Promise<T> = run().finally(() => {
    if (sending.get(threadId) === pending) sending.delete(threadId);
  });
  sending.set(threadId, pending);
  return pending;
}

/** Settles once the draft's send has handed off and reset, or failed. */
export function newChatSent(threadId: ThreadId): Promise<void> {
  return (sending.get(threadId) ?? Promise.resolve()).then(
    () => undefined,
    () => undefined,
  );
}

let draftMutationGeneration = 0;

/** Strips in-memory-only fields before persisting a draft's destination target. */
export function persistedNewChatTarget(
  draft: NewChatDraft,
  environmentId: EnvironmentId,
  projectId: ProjectId,
) {
  const { contentEnvironmentIds: _, ...persisted } = draft;
  return { ...persisted, environmentId, projectId };
}

function migrateNewChatComposerSettings(
  settings: ComposerSettings,
  toEnvironmentId: EnvironmentId,
  toProjectId: ProjectId,
): ComposerSettings {
  const { modelSelection, ...rest } = settings;
  if (modelSelection === undefined) return rest;
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(toEnvironmentId));
  if (config === null) return rest;
  const models = buildModelOptions(config, null, toProjectId);
  return findModelOption(config, models, modelSelection) ? { ...rest, modelSelection } : rest;
}

/** Whether `threadId` holds unsent text, files, imports, or review comments on `environmentId`. */
export function hasNewChatContent(
  environmentId: EnvironmentId | null,
  threadId: ThreadId,
): boolean {
  if (environmentId === null) return false;
  const key = `${environmentId}:${threadId}`;
  const draft = readComposerDraft(key);
  return (
    draft.text.trim() !== "" ||
    draft.records.length > 0 ||
    readDraftAttachments(key).length > 0 ||
    draftImportsPending(key) ||
    readPendingReviewComments({ environmentId, threadId }).length > 0
  );
}

/** Takes an unsent new chat's text, files and review comments along to another machine. */
export function moveNewChatContent(
  threadId: ThreadId,
  from: EnvironmentId | null,
  to: EnvironmentId,
  toThreadId: ThreadId = threadId,
  position: "before" | "after" = "before",
): void {
  if (from === null || (from === to && threadId === toThreadId)) return;
  const fromKey = `${from}:${threadId}`;
  const toKey = `${to}:${toThreadId}`;
  Atom.batch(() => {
    forgetNewChatTarget(fromKey);
    const source = readComposerDraft(fromKey);
    if (source.text !== "" || source.records.length > 0) {
      if (position === "after") {
        appendComposerDraft(toKey, source.text, source.records);
      } else {
        restoreComposerDraft(toKey, source.text, source.records);
      }
      clearComposerDraft(fromKey);
    }
    moveDraftAttachments(fromKey, toKey, to);
    moveReviewComments(
      { environmentId: from, threadId },
      { environmentId: to, threadId: toThreadId },
    );
  });
}

/**
 * Moves a new-chat draft to a concrete project on `toEnvironmentId`, preserving its text,
 * attachments, review comments, permission mode, and compatible model selection atomically.
 */
export function retargetNewChatDraft(input: {
  readonly draft: NewChatDraft;
  readonly fromEnvironmentId?: EnvironmentId | null;
  readonly toEnvironmentId: EnvironmentId;
  readonly toProjectId: ProjectId;
  readonly patch?: Partial<
    Omit<NewChatDraft, "threadId" | "environmentId" | "projectId" | "contentEnvironmentIds">
  >;
}): NewChatDraft {
  draftMutationGeneration += 1;
  const { draft, toEnvironmentId, toProjectId } = input;
  const sourceEnvironments = [
    ...(draft.contentEnvironmentIds ?? []),
    ...(input.fromEnvironmentId ? [input.fromEnvironmentId] : []),
    ...(draft.environmentId ? [draft.environmentId] : []),
  ].filter((id, index, list) => list.indexOf(id) === index);
  const targetAlreadyStarted = newChatStarted({
    environmentId: toEnvironmentId,
    threadId: draft.threadId,
  });
  const nextThreadId = targetAlreadyStarted ? ThreadId.make(randomUUID()) : draft.threadId;
  const { pullRequestReference, contentEnvironmentIds: _, explicitEnvironmentId, ...rest } = draft;
  const sameProject =
    draft.environmentId === toEnvironmentId &&
    draft.projectId === toProjectId &&
    draft.threadId === nextThreadId;
  const nextDraft: NewChatDraft = {
    ...rest,
    ...(explicitEnvironmentId === toEnvironmentId ? { explicitEnvironmentId } : {}),
    ...(sameProject && pullRequestReference !== undefined ? { pullRequestReference } : {}),
    ...input.patch,
    threadId: nextThreadId,
    environmentId: toEnvironmentId,
    projectId: toProjectId,
  };
  Atom.batch(() => {
    const toKey = `${toEnvironmentId}:${nextThreadId}`;
    const eligible = sourceEnvironments.filter(
      (id) => !newChatStarted({ environmentId: id, threadId: draft.threadId }),
    );
    const toHasContent = !targetAlreadyStarted && hasNewChatContent(toEnvironmentId, nextThreadId);
    const targetIndex = targetAlreadyStarted ? -1 : eligible.indexOf(toEnvironmentId);
    if (!toHasContent || targetIndex < 0) {
      for (const sourceId of eligible) {
        if (sourceId === toEnvironmentId && draft.threadId === nextThreadId) continue;
        moveNewChatContent(draft.threadId, sourceId, toEnvironmentId, nextThreadId, "after");
      }
    } else {
      for (let i = targetIndex - 1; i >= 0; i -= 1) {
        moveNewChatContent(draft.threadId, eligible[i]!, toEnvironmentId, nextThreadId, "before");
      }
      for (let i = targetIndex + 1; i < eligible.length; i += 1) {
        moveNewChatContent(draft.threadId, eligible[i]!, toEnvironmentId, nextThreadId, "after");
      }
    }
    const settingsSourceId =
      eligible.find(
        (id) =>
          Object.keys(
            appAtomRegistry.get(
              composerSettingsAtom({ environmentId: id, threadId: draft.threadId }),
            ),
          ).length > 0,
      ) ?? null;
    let nextSettings: ComposerSettings;
    if (
      settingsSourceId !== null &&
      (settingsSourceId !== toEnvironmentId || draft.threadId !== nextThreadId)
    ) {
      const sourceRef = { environmentId: settingsSourceId, threadId: draft.threadId };
      const sourceSettings = appAtomRegistry.get(composerSettingsAtom(sourceRef));
      nextSettings = migrateNewChatComposerSettings(sourceSettings, toEnvironmentId, toProjectId);
      appAtomRegistry.set(composerSettingsAtom(sourceRef), {});
      appAtomRegistry.set(
        composerSettingsAtom({ environmentId: toEnvironmentId, threadId: nextThreadId }),
        nextSettings,
      );
    } else {
      nextSettings = appAtomRegistry.get(
        composerSettingsAtom({ environmentId: toEnvironmentId, threadId: nextThreadId }),
      );
    }
    const movedText = readComposerDraft(toKey).text;
    const movedAttachments = readDraftAttachments(toKey);
    if (movedText.trim() !== "" || movedAttachments.length > 0) {
      setNewChatTarget(persistedNewChatTarget(nextDraft, toEnvironmentId, toProjectId), {
        ...nextSettings,
        attachments: movedAttachments,
      });
    }
    if (appAtomRegistry.get(newChatDraftAtom)?.threadId === draft.threadId) {
      appAtomRegistry.set(newChatDraftAtom, nextDraft);
    }
  });
  return nextDraft;
}

/** Moves a removed checkout's unsent new chats, files included, to another checkout of its project. */
export async function moveUnsentNewChats(
  from: ScopedProjectRef,
  to: ScopedProjectRef,
): Promise<void> {
  await restoreUnsentNewChats();
  const readUnsent = () =>
    Object.entries(appAtomRegistry.get(composerDraftsAtom)).flatMap(
      ([key, { newChat, newChatPicks }]) =>
        newChat?.environmentId === from.environmentId &&
        newChat.projectId === from.projectId &&
        !appAtomRegistry.get(creationStartedAtom(newChat))
          ? [{ key, newChat, picks: newChatPicks ?? { attachments: [] } }]
          : [],
    );
  // A send that fails puts its content back, so it moves only once settled.
  await Promise.all(readUnsent().map(({ newChat }) => newChatSent(newChat.threadId)));

  const sameMachine = to.environmentId === from.environmentId;
  const unsent = readUnsent();
  Atom.batch(() => {
    for (const { newChat, picks } of unsent) {
      const { explicitEnvironmentId, ...restNewChat } = newChat;
      const moved = {
        ...restNewChat,
        ...(explicitEnvironmentId === to.environmentId ? { explicitEnvironmentId } : {}),
        ...to,
        // Another machine may lack the branch.
        baseBranch: sameMachine ? newChat.baseBranch : null,
        repositories: null,
      };
      if (sameMachine) {
        setNewChatTarget(moved, picks);
      } else {
        const { attachments, ...rest } = picks;
        const settings = migrateNewChatComposerSettings(rest, to.environmentId, to.projectId);
        moveNewChatContent(newChat.threadId, from.environmentId, to.environmentId);
        appAtomRegistry.set(
          composerSettingsAtom({ environmentId: from.environmentId, threadId: newChat.threadId }),
          {},
        );
        appAtomRegistry.set(composerSettingsAtom(moved), settings);
        setNewChatTarget(moved, { ...settings, attachments });
      }
      if (appAtomRegistry.get(newChatDraftAtom)?.threadId === newChat.threadId) {
        appAtomRegistry.set(newChatDraftAtom, moved);
      }
    }
  });
}

/** Opens a draft: reuses the last project when `useLastProjectForNewThreads` is enabled. */
export function beginNewChat(): void {
  draftMutationGeneration += 1;
  const generation = draftMutationGeneration;
  const preferences = readPreferences();
  const previous = appAtomRegistry.get(newChatDraftAtom);
  const remembered = preferences.lastThreadProject;
  const seed = !preferences.useLastProjectForNewThreads
    ? null
    : remembered !== null
      ? {
          environmentId: EnvironmentId.make(remembered.environmentId),
          projectId: ProjectId.make(remembered.projectId),
        }
      : previous;
  const { pendingScratchProject, ...resolvedSeed } = resolveNewChatSeed({
    environmentId: seed?.environmentId ?? null,
    projectId: seed?.projectId ?? null,
  });
  const draft: NewChatDraft = {
    ...freshDraft(),
    ...resolvedSeed,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  if (pendingScratchProject === null) return;
  queueMicrotask(() => {
    if (draftMutationGeneration !== generation) return;
    if (appAtomRegistry.get(newChatDraftAtom)?.threadId !== draft.threadId) return;
    void openNewThreadProject(pendingScratchProject).then((opened) => {
      if (opened === pendingScratchProject || draftMutationGeneration !== generation) return;
      const current = appAtomRegistry.get(newChatDraftAtom);
      if (
        current === null ||
        current.threadId !== draft.threadId ||
        current.explicitEnvironmentId !== undefined ||
        current.environmentId !== pendingScratchProject.environmentId ||
        current.projectId !== pendingScratchProject.id ||
        sending.has(current.threadId) ||
        newChatStarted({ environmentId: current.environmentId, threadId: current.threadId })
      ) {
        return;
      }
      retargetNewChatDraft({
        draft: current,
        toEnvironmentId: opened.environmentId,
        toProjectId: opened.id,
        patch: { workspaceMode: "local", baseBranch: null, repositories: null },
      });
    });
  });
}

/** Opens a draft on the pull request's project, to run in the PR's worktree. */
export function beginNewChatFromPullRequest(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly pullRequestReference: string;
}): NewChatDraft {
  draftMutationGeneration += 1;
  const draft: NewChatDraft = {
    ...freshDraft(),
    environmentId: input.environmentId,
    projectId: input.projectId,
    workspaceMode: "worktree",
    pullRequestReference: input.pullRequestReference,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  return draft;
}

/** Opens a draft on one of a group's projects, for a thread that joins the group. */
export function beginNewChatInGroup(projectRef: ScopedProjectRef, group: ThreadGroup): void {
  draftMutationGeneration += 1;
  appAtomRegistry.set(newChatDraftAtom, {
    ...freshDraft(),
    environmentId: projectRef.environmentId,
    projectId: projectRef.projectId,
    group,
  });
}

export function updateNewChat(patch: Partial<Omit<NewChatDraft, "threadId">>): void {
  draftMutationGeneration += 1;
  const current = appAtomRegistry.get(newChatDraftAtom);
  if (current === null) return;
  const { explicitEnvironmentId, ...currentWithoutExplicit } = current;
  // A pull request belongs to the project it was opened on.
  const sameProject =
    (patch.environmentId === undefined || patch.environmentId === current.environmentId) &&
    (patch.projectId === undefined || patch.projectId === current.projectId);
  const keepExplicit =
    explicitEnvironmentId !== undefined &&
    (patch.environmentId === undefined || patch.environmentId === explicitEnvironmentId);
  const { pullRequestReference, ...next } = {
    ...currentWithoutExplicit,
    ...(keepExplicit ? { explicitEnvironmentId } : {}),
    ...(sameProject ? {} : { pullRequestReference: undefined }),
    ...patch,
  };
  // The saved draft's schema takes a missing key, not an undefined one.
  appAtomRegistry.set(newChatDraftAtom, {
    ...next,
    ...(pullRequestReference !== undefined ? { pullRequestReference } : {}),
  });
}

export function projectSettingsOf(config: ServerConfig | null, project: EnvironmentProject | null) {
  return resolveProjectSettings(
    config?.settings ?? DEFAULT_SERVER_SETTINGS,
    project?.id ?? null,
    project,
  ).settings;
}

/**
 * The model a new thread starts on when the composer has no pick, as apps/mobile resolves it:
 * the project's default, else the model last used for a new chat (`lastUsed`), else the provider
 * default. A default is swapped for the fallback while its limit is spent. The t3.json project
 * file's overrides are not read.
 */
export function defaultNewThreadModel(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
  lastUsed: ModelSelection | null,
): ModelSelection | null {
  const settings = projectSettingsOf(config, project);
  const options = buildModelOptions(config, null, project?.id ?? null);
  const projectDefault = settings.defaultModelSelection ?? null;
  const usableDefault =
    projectDefault !== null && findModelOption(config, options, projectDefault) !== null
      ? projectDefault
      : null;
  const lastOption = findModelOption(config, options, lastUsed);
  const usableLast =
    lastUsed !== null &&
    lastOption !== null &&
    (!lastOption.isLegacy || lastOption.driver === "antigravity")
      ? normalizeSelectionOptions(lastUsed, lastOption.driver, lastOption.capabilities)
      : null;
  const defaultSelection =
    usableDefault ??
    options.find((option) => option.isDefault)?.selection ??
    options[0]?.selection ??
    null;
  return resolveNewThreadModelSelection({
    defaultSelection,
    explicitSelection: usableDefault === null ? usableLast : null,
    fallbackSelection: config?.settings.fallbackModelSelection ?? null,
    providers: config?.providers ?? [],
    now: Date.now(),
    ...(config ? { settings: config.settings } : {}),
    projectId: project?.id ?? null,
  }).selection;
}

/** Keeps a pick's options for its model and, in a new chat, the pick for the next new chat. */
export function rememberModelPick(threadId: ThreadId, pick: ModelSelection): void {
  void savePreferences({
    modelOptionMemory: rememberModelOptions(readPreferences().modelOptionMemory, pick),
    ...(appAtomRegistry.get(newChatDraftAtom)?.threadId === threadId
      ? { lastModelSelection: pick }
      : {}),
  });
}

export function defaultNewThreadRuntimeMode(
  config: ServerConfig | null,
  project: EnvironmentProject | null,
): RuntimeMode {
  return projectSettingsOf(config, project).defaultRuntimeMode;
}

/** Where a project's new thread runs unless the draft picks: its first may stay in a new folder. */
export const defaultWorkspaceModeAtom = Atom.family(
  ({ environmentId, projectId }: ScopedProjectRef) =>
    Atom.make((get) => {
      const config = get(serverEnvironment.configValueAtom(environmentId));
      const project = get(environmentProjects.projectAtom({ environmentId, projectId }));
      const projectSettings = resolveProjectSettings(
        config?.settings ?? DEFAULT_SERVER_SETTINGS,
        projectId,
        project,
        null,
      );
      const modeWhen = (projectHasThreads: boolean) =>
        resolveNewThreadEnvMode({
          projectId,
          projectSettings,
          workspaceRoot: project?.workspaceRoot ?? null,
          newProjectsRoot: config?.newProjectsRoot,
          projectHasThreads,
        });
      const first = modeWhen(false);
      const later = modeWhen(true);
      // Grouping every thread by project is only worth it when the answer depends on it.
      return first !== later && get(projectHasThreadsAtom({ environmentId, projectId }))
        ? later
        : first;
    }).pipe(Atom.withLabel(`nitro:default-workspace-mode:${environmentId}:${projectId}`)),
);

/**
 * Saves the thread with its first message to the outbox, which creates it as apps/mobile's outbox
 * delivers a new task. Resolves once it is saved: why it could not be, else whether it waits for
 * its environment (`queued`) rather than starting now.
 */
export async function startNewChat(input: {
  readonly draft: NewChatDraft;
  readonly text: string;
  readonly attachments: ReadonlyArray<DraftAttachment>;
  /** The records the text's mention chips name. */
  readonly mentions?: OrchestrationMessageContext | undefined;
  readonly messageId?: MessageId | undefined;
  readonly currentBranch: string | null;
  /** null while the project's refs are unread, as when its environment is offline. */
  readonly isGitRepo: boolean | null;
  /** A non-Git project folder whose tracked Git repositories can still get a worktree. */
  readonly tracksGitRepositories: boolean;
}): Promise<
  | { readonly failure: string; readonly discardDraft?: boolean }
  | { readonly failure: null; readonly queued: boolean }
> {
  const { draft, text } = input;
  if (draft.environmentId === null || draft.projectId === null) {
    return { failure: mNow(msg("Choose a project first.")) };
  }
  const environmentId = draft.environmentId;
  // Read live: a `/captain` in this same send armed it after the last render.
  const current = appAtomRegistry.get(newChatDraftAtom);
  const captain = (current?.threadId === draft.threadId ? current : draft).captain === true;
  const project = appAtomRegistry.get(
    environmentProjects.projectAtom({ environmentId, projectId: draft.projectId }),
  );
  if (project === null) return { failure: mNow(msg("This project is not loaded yet.")) };
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const settings = appAtomRegistry.get(
    composerSettingsAtom({ environmentId, threadId: draft.threadId }),
  );
  const lastModel = readPreferences().lastModelSelection;
  const modelSelection =
    settings.modelSelection ?? defaultNewThreadModel(config, project, lastModel);
  if (modelSelection === null) {
    return { failure: mNow(msg("No model is available on this environment.")) };
  }
  const runtimeMode =
    settings.runtimeMode !== undefined &&
    managedRuntimeModeDenial(config?.managedPolicy, settings.runtimeMode) === undefined
      ? settings.runtimeMode
      : defaultNewThreadRuntimeMode(config, project);
  const canWorktree = input.isGitRepo !== false || input.tracksGitRepositories;
  const workspaceMode = canWorktree
    ? (draft.workspaceMode ??
      appAtomRegistry.get(defaultWorkspaceModeAtom({ environmentId, projectId: project.id })))
    : "local";
  const branch =
    workspaceMode === "worktree" ? (draft.baseBranch ?? input.currentBranch) : input.currentBranch;
  const startFromOrigin =
    input.isGitRepo !== false &&
    (draft.startFromOrigin ?? projectSettingsOf(config, project).newWorktreesStartFromOrigin);
  // Context chips added to the draft, such as the pull request it starts from.
  const chips = takeReviewComments(
    { environmentId, threadId: draft.threadId },
    text,
    undefined,
    input.mentions?.records.length,
  );
  const records = [...(input.mentions?.records ?? []), ...(chips.context?.records ?? [])];
  const title = newChatTitle(text, input.attachments);
  const outcome = await enqueueNewChat({
    environmentId,
    threadId: draft.threadId,
    messageId: input.messageId ?? MessageId.make(randomUUID()),
    commandId: CommandId.make(randomUUID()),
    text: chips.text,
    ...(records.length > 0 ? { context: { version: 1 as const, records } } : {}),
    ...(workspaceMode === "worktree" && draft.pullRequestReference
      ? { pullRequestReference: draft.pullRequestReference }
      : {}),
    ...(draft.group ? { group: draft.group } : {}),
    attachments: input.attachments,
    title,
    modelSelection,
    runtimeMode,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    projectId: project.id,
    projectTitle: project.title,
    projectCwd: project.workspaceRoot,
    workspaceMode,
    branch,
    startFromOrigin,
    ...(workspaceMode === "worktree" && draft.repositories !== null
      ? { repositories: draft.repositories }
      : {}),
    ...(captain && config?.settings.captainsEnabled !== false ? { captain: true } : {}),
    createdAt: new Date().toISOString(),
  }).catch((error: unknown) => {
    chips.restore();
    throw error;
  });
  if (outcome === null) chips.restore();
  else chips.commit();
  if (outcome === null || outcome === "removed") {
    return {
      failure: mNow(msg("The task could not be saved to the outbox.")),
      discardDraft: outcome === "removed",
    };
  }
  if (!appAtomRegistry.get(unsentNewChatsReadyAtom)) void restoreUnsentNewChats();
  armLiveActivityForLocalWork({
    environmentId,
    threadTitle: title,
    projectTitle: project.title,
  });
  // The last pick can belong to another draft than the one sent.
  const picked = settings.modelSelection;
  if (picked && !(lastModel && modelSelectionsEqual(lastModel, picked))) {
    void savePreferences({ lastModelSelection: picked });
  }
  if (!isScratchProject(project, config?.scratchWorkspaceRoot)) {
    const last = readPreferences().lastThreadProject;
    if (last?.environmentId !== environmentId || last?.projectId !== project.id) {
      void savePreferences({ lastThreadProject: { environmentId, projectId: project.id } });
    }
  }
  return { failure: null, queued: outcome.queued };
}

const NEW_CHAT_PICKER_ROUTE_NAMES = new Set([
  "NewChatBranch",
  "NewChatEnvironment",
  "NewChatProject",
  "NewChatRepositories",
]);

/** Reopens an unsent draft, restoring persisted picks if live composer settings were cleared. */
export function openUnsentNewChat(draft: NewChatDraft): void {
  if (draft.environmentId !== null) {
    const key = `${draft.environmentId}:${draft.threadId}`;
    const picks = readComposerDraft(key).newChatPicks;
    if (picks !== undefined) {
      const { attachments: _, ...savedSettings } = picks;
      const settingsAtom = composerSettingsAtom({
        environmentId: draft.environmentId,
        threadId: draft.threadId,
      });
      if (
        Object.keys(appAtomRegistry.get(settingsAtom)).length === 0 &&
        Object.keys(savedSettings).length > 0
      ) {
        appAtomRegistry.set(settingsAtom, savedSettings);
      }
    }
  }
  appAtomRegistry.set(newChatDraftAtom, draft);
}

/**
 * When New Chat pickers sit immediately above `routeKey`, returns their count, topmost picker key,
 * and whether they reach the top of the stack so a background send can remove them cleanly.
 */
export function newChatPickerPopTarget(
  routes: ReadonlyArray<{ readonly key: string; readonly name: string }>,
  routeKey: string,
): { readonly count: number; readonly topKey: string; readonly coversTop: boolean } | null {
  const index = routes.findIndex((entry) => entry.key === routeKey);
  if (index < 0) return null;
  const above = routes.slice(index + 1);
  let count = 0;
  while (count < above.length && NEW_CHAT_PICKER_ROUTE_NAMES.has(above[count]!.name)) {
    count += 1;
  }
  if (count === 0) return null;
  return { count, topKey: above[count - 1]!.key, coversTop: count === above.length };
}

/** Starts the next draft once the sent one has left the screen, so it never shows blank. */
export function resetNewChat(
  sent: NewChatDraft,
  options?: {
    readonly reuseProject?: boolean;
    readonly storedEnvironmentId?: EnvironmentId | null;
  },
): void {
  forgetNewChatTarget(`${sent.environmentId}:${sent.threadId}`);
  // The outbox already holds the chat; a kill before the delayed save would bring the draft back.
  void flushComposerDrafts();
  // A draft opened since or moved to another machine is the user's next thread; only the one sent is replaced.
  const current = appAtomRegistry.get(newChatDraftAtom);
  const matchesStored =
    options !== undefined &&
    "storedEnvironmentId" in options &&
    current?.environmentId === options.storedEnvironmentId;
  if (
    current?.threadId !== sent.threadId ||
    (current.environmentId !== sent.environmentId && !matchesStored)
  ) {
    return;
  }
  appAtomRegistry.set(
    newChatDraftAtom,
    options?.reuseProject !== false && readPreferences().useLastProjectForNewThreads
      ? freshDraft(sent)
      : freshDraft(),
  );
}
