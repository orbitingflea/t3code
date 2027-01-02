import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const {
  enqueueNewChat,
  moveDraftAttachments,
  openNewThreadProject,
  readDraftAttachments,
  resolveNewChatSeed,
  restoreDraftAttachments,
  saved,
} = vi.hoisted(() => ({
  saved: {
    config: null as object | null,
    preferences: { useLastProjectForNewThreads: false, lastThreadProject: null } as object,
    attachmentsByKey: new Map<string, Array<typeof photo>>(),
  },
  enqueueNewChat: vi.fn<typeof import("./threadOutbox.ts").enqueueNewChat>(async () => ({
    queued: true,
  })),
  moveDraftAttachments: vi.fn((fromKey: string, toKey: string) => {
    const existing = saved.attachmentsByKey.get(fromKey);
    if (existing) {
      saved.attachmentsByKey.delete(fromKey);
      saved.attachmentsByKey.set(toKey, [
        ...(saved.attachmentsByKey.get(toKey) ?? []),
        ...existing,
      ]);
    }
  }),
  readDraftAttachments: vi.fn((key: string) => saved.attachmentsByKey.get(key) ?? []),
  restoreDraftAttachments: vi.fn(),
  resolveNewChatSeed: vi.fn(
    (seed: {
      readonly environmentId: EnvironmentId | null;
      readonly projectId: ProjectId | null;
    }) => ({
      ...seed,
      pendingScratchProject: null as object | null,
    }),
  ),
  openNewThreadProject: vi.fn(async (project: object) => project),
}));

const photo = {
  id: "photo",
  path: "composer-attachments/photo.png",
  name: "photo.png",
  mimeType: "image/png",
  sizeBytes: 10,
  kind: "image" as const,
  width: 1,
  height: 1,
  thumbnailPath: "",
};

vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "thread",
  t3Platform: () => ({
    readDocumentFile: async () => {
      const draft = appAtomRegistry.get(newChatDraftAtom);
      const newChat = { ...draft, threadId: "unsent", baseBranch: "release" };
      return JSON.stringify({
        version: 1,
        drafts: {
          "env:existing": { text: "Follow-up" },
          "env:queued": {
            text: "Queued",
            newChat: { ...newChat, threadId: "queued" },
            newChatPicks: { attachments: [photo] },
          },
          "env:sent": { text: "Sent", newChat: { ...newChat, threadId: "sent" } },
          "env:unsent": {
            text: "Check the build",
            newChat,
            newChatPicks: {
              modelSelection: { instanceId: "claude", model: "haiku" },
              runtimeMode: "approval-required",
              attachments: [photo],
            },
          },
        },
      });
    },
    writeDocumentFile: async () => {},
  }),
}));
vi.mock("./composerAttachments.ts", () => ({
  draftAttachmentsAtom: () => Atom.make([]),
  draftImportsPending: () => false,
  moveDraftAttachments,
  readDraftAttachments,
  restoreDraftAttachments,
}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: () => {},
}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("./newThreadProject.ts", () => ({
  resolveNewChatSeed,
  openNewThreadProject,
}));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => saved.preferences,
  savePreferences: async (patch: object) => {
    saved.preferences = { ...saved.preferences, ...patch };
  },
}));
vi.mock("./server.ts", () => ({
  serverEnvironment: { configValueAtom: () => Atom.make(() => saved.config) },
}));
vi.mock("./threadOutbox.ts", () => ({
  enqueueNewChat,
  pendingTasksAtom: Atom.make([]),
  startThreadOutbox: vi.fn(async () => true).mockImplementationOnce(() => outboxReady.promise),
  threadPendingMessageAtom: (key: string) => (key === "env:queued" ? queued : Atom.make(null)),
}));
const settingsByKey = new Map<string, ReturnType<typeof Atom.make<object>>>();
const settingsAtomFor = (key: string) => {
  let atom = settingsByKey.get(key);
  if (!atom) {
    atom = Atom.make<object>({}).pipe(Atom.keepAlive);
    settingsByKey.set(key, atom);
  }
  return atom;
};

vi.mock("./threads.ts", () => ({
  projectHasThreadsAtom: () => projectHasThreads,
  environmentThreadShells: {
    threadShellAtom: ({ threadId }: { threadId: string }) =>
      Atom.make(threadId === "sent" ? {} : null),
  },
  composerSettingsAtom: ({
    environmentId,
    threadId,
  }: {
    readonly environmentId: string;
    readonly threadId: string;
  }) =>
    threadId === "unsent"
      ? unsentSettings
      : threadId === "unpicked"
        ? Atom.make({})
        : threadId === "picked"
          ? Atom.make({ modelSelection: lastUsed })
          : threadId === "migrated" ||
              threadId === "thread-unsent-restore" ||
              threadId === "thread-share-migrate" ||
              threadId === "thread-share-return"
            ? settingsAtomFor(`${environmentId}:${threadId}`)
            : Atom.make({ modelSelection: { instanceId: "codex", model: "gpt-5" } }),
  environmentProjects: {
    projectAtom: () =>
      Atom.make({ id: "project", title: "Project", workspaceRoot: "/projects/repo", scripts: [] }),
  },
}));

import * as drafts from "./composerDrafts.ts";
import {
  beginNewChat,
  beginNewChatFromPullRequest,
  hasNewChatContent,
  moveUnsentNewChats,
  newChatDraftAtom,
  newChatPickerPopTarget,
  newChatSent,
  openUnsentNewChat,
  pendingTasksAtom,
  resetNewChat,
  retargetNewChatDraft,
  selectNewChatProject,
  restoreUnsentNewChats,
  sendNewChat,
  startNewChat,
  switchNewChatEnvironmentWithoutProject,
  updateNewChat,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import { addPullRequestContext } from "./reviewComments.ts";

const lastUsed = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "fable",
  options: [{ id: "effort", value: "max" }],
};
const unsentSettings = Atom.make<object>({}).pipe(Atom.keepAlive);
const queued = Atom.make<object | null>({}).pipe(Atom.keepAlive);
const projectHasThreads = Atom.make(false).pipe(Atom.keepAlive);
const outboxReady = Promise.withResolvers<boolean>();

const pullRequestReference = "https://github.com/acme/repo/pull/123";

beforeEach(() => {
  enqueueNewChat.mockClear();
  beginNewChatFromPullRequest({
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    pullRequestReference,
  });
});

const send = (overrides: { readonly isGitRepo?: boolean; readonly threadId?: string } = {}) => {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft === null) throw new Error("no draft");
  return startNewChat({
    draft: { ...draft, threadId: ThreadId.make(overrides.threadId ?? "thread") },
    text: "hello",
    attachments: [],
    currentBranch: "main",
    isGitRepo: overrides.isGitRepo ?? true,
    tracksGitRepositories: false,
  });
};

it("reopens only the unsent draft and leaves its content on its environment when switching", async () => {
  const pending = () => appAtomRegistry.get(pendingTasksAtom(undefined));
  const restoring = restoreUnsentNewChats();
  await drafts.waitForComposerDraftsLoaded();
  expect(pending()).toEqual([]);
  outboxReady.resolve(false);
  await restoring;
  expect(pending()).toEqual([]);
  expect(restoreDraftAttachments).not.toHaveBeenCalled();
  const saved = drafts.readComposerDraft("env:unsent").newChat!;
  const fresh = { ...saved, threadId: ThreadId.make("fresh") };
  drafts.setComposerDraftText("env:fresh", "Typed offline");
  drafts.setNewChatTarget(fresh, { runtimeMode: "approval-required", attachments: [] });
  expect(pending()).toMatchObject([{ title: "Typed offline", draft: fresh }]);
  await restoreUnsentNewChats();
  expect(appAtomRegistry.get(unsentSettings)).toEqual({
    modelSelection: { instanceId: "claude", model: "haiku" },
    runtimeMode: "approval-required",
  });
  expect(restoreDraftAttachments).toHaveBeenCalledWith("env:unsent", "env", [photo]);
  expect(restoreDraftAttachments).toHaveBeenCalledTimes(1);
  appAtomRegistry.set(queued, null);
  expect(appAtomRegistry.get(pendingTasksAtom("env:unsent"))).toMatchObject([{ draft: fresh }]);
  expect(drafts.readComposerDraft("env:sent")).toEqual({ text: "Sent", records: [] });
  drafts.forgetNewChatTarget("env:fresh");
  expect(saved.baseBranch).toBe("release");
  expect(pending()).toMatchObject([{ title: "Check the build", draft: saved }]);

  appAtomRegistry.set(newChatDraftAtom, saved);
  const other = EnvironmentId.make("other");
  updateNewChat({ environmentId: other, projectId: null });
  expect(drafts.readComposerDraft("env:unsent").text).toBe("Check the build");
  selectNewChatProject(other, ProjectId.make("next"));
  expect(drafts.readComposerDraft("other:unsent")).toEqual({ text: "", records: [] });
  expect(pending()).toMatchObject([
    { title: "Check the build", draftKey: "env:unsent", draft: saved },
  ]);
  drafts.setComposerDraftText("env:unsent", " ");
  expect(pending()).toEqual([]);
});

it("moves a removed checkout's unsent chat, files included, to one on another machine", async () => {
  const from = { environmentId: EnvironmentId.make("env"), projectId: ProjectId.make("removed") };
  const to = { environmentId: EnvironmentId.make("other"), projectId: ProjectId.make("kept") };
  const chat = {
    ...appAtomRegistry.get(newChatDraftAtom)!,
    ...from,
    threadId: ThreadId.make("unpicked"),
    baseBranch: "release",
  };
  appAtomRegistry.set(newChatDraftAtom, chat);
  drafts.setComposerDraftText("env:unpicked", "Fix the login");
  drafts.setNewChatTarget(chat, { runtimeMode: "approval-required", attachments: [photo] });

  await moveUnsentNewChats(from, to);

  const moved = { ...chat, ...to, baseBranch: null };
  expect(drafts.readComposerDraft("other:unpicked")).toEqual({
    text: "Fix the login",
    records: [],
    newChat: moved,
    newChatPicks: { runtimeMode: "approval-required", attachments: [photo] },
  });
  expect(moveDraftAttachments).toHaveBeenCalledWith("env:unpicked", "other:unpicked", "other");
  expect(drafts.readComposerDraft("env:unpicked")).toEqual({ text: "", records: [] });
  expect(appAtomRegistry.get(newChatDraftAtom)).toEqual(moved);
});

it("starts a pull request chat switched to the current checkout without the pull request", async () => {
  updateNewChat({ workspaceMode: "local" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("keeps the pull request across workspace switches until a base branch is picked", async () => {
  updateNewChat({ workspaceMode: "local" });
  updateNewChat({ workspaceMode: "worktree" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    workspaceMode: "worktree",
    pullRequestReference,
  });

  updateNewChat({ baseBranch: "release", pullRequestReference: undefined });
  // An undefined key would fail the saved draft's schema.
  expect(appAtomRegistry.get(newChatDraftAtom)).not.toHaveProperty("pullRequestReference");
  await send();
  expect(enqueueNewChat.mock.calls[1]?.[0]).toMatchObject({ branch: "release" });
  expect(enqueueNewChat.mock.calls[1]?.[0].pullRequestReference).toBeUndefined();
});

it("keeps worktree picks only when reselecting the same project on the same environment", async () => {
  const projectId = ProjectId.make("project");
  updateNewChat({ baseBranch: "release", repositories: ["api"], pullRequestReference: undefined });
  selectNewChatProject(EnvironmentId.make("env"), projectId);
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    branch: "release",
    repositories: ["api"],
  });

  selectNewChatProject(EnvironmentId.make("other"), projectId);
  expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
    baseBranch: null,
    repositories: null,
  });
});

it("drops the pull request when the project cannot take a worktree", async () => {
  await send({ isGitRepo: false });
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("starts a new project's first thread in its folder and later ones in a worktree", async () => {
  saved.config = {
    settings: { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "worktree" },
    newProjectsRoot: "/projects",
  };
  updateNewChat({ workspaceMode: null });
  await send();
  appAtomRegistry.set(projectHasThreads, true);
  await send();
  expect(enqueueNewChat.mock.calls.map(([chat]) => chat.workspaceMode)).toEqual([
    "local",
    "worktree",
  ]);
  saved.config = null;
});

it("keeps the pull request chip for retry when the outbox could not be read", async () => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  const chip = pullRequestComposerContext(
    {
      number: 123,
      title: "Fix the build",
      url: pullRequestReference,
      headBranch: "fix-build",
      baseBranch: "main",
      state: "open",
      isDraft: false,
    },
    "pr-123",
  );
  addPullRequestContext(ref, chip);
  enqueueNewChat.mockResolvedValueOnce(null);

  expect((await send()).failure).toEqual(expect.any(String));
  expect((await send()).failure).toBeNull();
  expect(enqueueNewChat.mock.calls[1]?.[0].context?.records).toEqual([chip]);
});

it("holds an incoming share until the sent draft is reset, and releases it when the send throws", async () => {
  const sent = appAtomRegistry.get(newChatDraftAtom)!;
  const outbox = Promise.withResolvers<{ readonly queued: boolean }>();
  enqueueNewChat.mockReturnValueOnce(outbox.promise);
  const sending = sendNewChat(sent.threadId, async () => {
    await send();
    resetNewChat(sent);
  });
  const shareTarget = newChatSent(sent.threadId).then(() => appAtomRegistry.get(newChatDraftAtom));
  outbox.resolve({ queued: true });
  expect(await shareTarget).not.toBe(sent);
  await sending;

  const failing = sendNewChat(sent.threadId, () => Promise.reject(new Error("disk full")));
  await newChatSent(sent.threadId);
  await expect(failing).rejects.toThrow("disk full");
});

it("starts a new chat on the model and options the last one was sent with", async () => {
  const provider = (instanceId: string, model: string) => ({
    instanceId,
    driver: instanceId,
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    models: [{ slug: model, name: model, isCustom: false, isDefault: true, capabilities: null }],
  });
  saved.config = {
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [provider("codex", "gpt-5"), provider("claudeAgent", "fable")],
  };
  await send({ threadId: "picked" });
  await send({ threadId: "unpicked" });
  expect(enqueueNewChat.mock.calls[0]?.[0].modelSelection).toEqual(lastUsed);
  expect(enqueueNewChat.mock.calls[1]?.[0].modelSelection).toEqual(lastUsed);
});

it("preserves permission mode, compatible model, and deferred unsent drafts when retargeting machines", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const envC = EnvironmentId.make("env-c");
  const projA = ProjectId.make("proj-a");
  const projC = ProjectId.make("proj-c");
  const threadId = ThreadId.make("migrated");
  saved.config = {
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [
          { slug: "fable", name: "Fable", isCustom: false, isDefault: true, capabilities: null },
        ],
      },
    ],
  };
  const draft = {
    threadId,
    environmentId: envA,
    projectId: projA,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  appAtomRegistry.set(settingsAtomFor(`${envA}:${threadId}`), {
    modelSelection: lastUsed,
    runtimeMode: "approval-required",
  });
  drafts.setComposerDraftText(`${envA}:${threadId}`, "Keep approval required");
  saved.attachmentsByKey.set(`${envA}:${threadId}`, [photo]);
  drafts.setNewChatTarget(draft, {
    modelSelection: lastUsed,
    runtimeMode: "approval-required",
    attachments: [photo],
  });

  // Switching to a machine with no matching project keeps content & saved destination intact.
  expect(hasNewChatContent(envA, threadId)).toBe(true);
  expect(hasNewChatContent(envB, threadId)).toBe(false);
  updateNewChat({
    explicitEnvironmentId: envB,
    environmentId: envB,
    projectId: null,
    contentEnvironmentIds: [envA],
  });
  expect(drafts.readComposerDraft(`${envA}:${threadId}`).newChat?.projectId).toBe(projA);
  expect(drafts.readComposerDraft(`${envA}:${threadId}`).newChatPicks?.attachments).toEqual([
    photo,
  ]);
  // Incoming shares while waiting write to the newly selected environment (`envB`); picking a
  // project on any environment (`envC`) preserves both the original and shared content.
  drafts.setComposerDraftText(`${envB}:${threadId}`, "Shared note");
  const sharedPhoto = { ...photo, id: "shared-photo", name: "shared.png" };
  saved.attachmentsByKey.set(`${envB}:${threadId}`, [sharedPhoto]);

  // Choosing a project via selectNewChatProject (e.g. Add project) migrates deferred content and clears stale explicitEnvironmentId.
  selectNewChatProject(envC, projC);
  expect(appAtomRegistry.get(settingsAtomFor(`${envC}:${threadId}`))).toEqual({
    modelSelection: lastUsed,
    runtimeMode: "approval-required",
  });
  expect(appAtomRegistry.get(settingsAtomFor(`${envA}:${threadId}`))).toEqual({});
  expect(drafts.readComposerDraft(`${envC}:${threadId}`)).toMatchObject({
    text: "Keep approval required\n\nShared note",
    newChat: { environmentId: envC, projectId: projC },
    newChatPicks: {
      modelSelection: lastUsed,
      runtimeMode: "approval-required",
      attachments: [photo, sharedPhoto],
    },
  });
  expect(drafts.readComposerDraft(`${envB}:${threadId}`).text).toBe("");
  expect(drafts.readComposerDraft(`${envA}:${threadId}`).newChat).toBeUndefined();
  expect(appAtomRegistry.get(newChatDraftAtom)?.contentEnvironmentIds).toBeUndefined();
  expect(appAtomRegistry.get(newChatDraftAtom)?.explicitEnvironmentId).toBeUndefined();

  // Retargeting to an environment whose config is unavailable drops unverified modelSelection and clears stale explicitEnvironmentId.
  updateNewChat({ explicitEnvironmentId: envC });
  saved.config = null;
  retargetNewChatDraft({
    draft: appAtomRegistry.get(newChatDraftAtom)!,
    toEnvironmentId: envB,
    toProjectId: ProjectId.make("proj-b"),
  });
  expect(appAtomRegistry.get(settingsAtomFor(`${envB}:${threadId}`))).toEqual({
    runtimeMode: "approval-required",
  });
  expect(appAtomRegistry.get(newChatDraftAtom)?.explicitEnvironmentId).toBeUndefined();
});

it("opens a missing default-machine scratch folder when beginNewChat reuses a previous scratch draft", async () => {
  const localId = EnvironmentId.make("local");
  const defaultId = EnvironmentId.make("remote");
  const localScratch = {
    environmentId: localId,
    id: ProjectId.make("scratch-local"),
    title: "No project",
    workspaceRoot: "/local/scratch",
    isScratch: true,
    scripts: [],
  };
  const remoteScratch = {
    environmentId: defaultId,
    id: ProjectId.make("scratch-remote"),
    title: "No project",
    workspaceRoot: "/remote/scratch",
    isScratch: true,
    scripts: [],
  };
  saved.preferences = { useLastProjectForNewThreads: true, lastThreadProject: null };
  resolveNewChatSeed.mockReturnValueOnce({
    environmentId: localId,
    projectId: localScratch.id,
    pendingScratchProject: localScratch,
  });
  openNewThreadProject.mockResolvedValueOnce(remoteScratch);

  beginNewChat();
  expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
    environmentId: localId,
    projectId: localScratch.id,
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(openNewThreadProject).toHaveBeenCalledWith(localScratch);
  expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
    environmentId: defaultId,
    projectId: remoteScratch.id,
  });

  // Immediate selectNewChatProject overrides the pending open without invoking openNewThreadProject.
  openNewThreadProject.mockClear();
  resolveNewChatSeed.mockReturnValueOnce({
    environmentId: localId,
    projectId: localScratch.id,
    pendingScratchProject: localScratch,
  });
  beginNewChat();
  selectNewChatProject(localId, ProjectId.make("chosen"));
  await Promise.resolve();
  expect(openNewThreadProject).not.toHaveBeenCalled();
});

it("resetNewChat ignores a draft that moved to another machine and respects reuseProject: false", () => {
  const envA = EnvironmentId.make("env-reset-a");
  const envB = EnvironmentId.make("env-reset-b");
  const projA = ProjectId.make("proj-reset-a");
  const projB = ProjectId.make("proj-reset-b");
  const threadId = ThreadId.make("thread-reset-1");

  const moved = {
    threadId,
    environmentId: envB,
    projectId: projB,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, moved);

  resetNewChat({ ...moved, environmentId: envA, projectId: projA });
  expect(appAtomRegistry.get(newChatDraftAtom)).toBe(moved);

  resetNewChat(moved, { reuseProject: false });
  const replaced = appAtomRegistry.get(newChatDraftAtom);
  expect(replaced?.threadId).not.toBe(threadId);
  expect(replaced?.environmentId).toBeNull();
  expect(replaced?.projectId).toBeNull();

  saved.preferences = { useLastProjectForNewThreads: true, lastThreadProject: null };
  const fallbackDraft = {
    threadId: ThreadId.make("thread-reset-fallback"),
    environmentId: envA,
    projectId: null,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, fallbackDraft);
  resetNewChat(
    { ...fallbackDraft, environmentId: envB, projectId: projB },
    { storedEnvironmentId: envA },
  );
  const resetAfterFallback = appAtomRegistry.get(newChatDraftAtom);
  expect(resetAfterFallback?.threadId).not.toBe(fallbackDraft.threadId);
  expect(resetAfterFallback?.environmentId).toBe(envB);
  expect(resetAfterFallback?.projectId).toBe(projB);
});

it("retargetNewChatDraft allocates a fresh threadId when returning to a machine that already started it", () => {
  const envA = EnvironmentId.make("env");
  const envB = EnvironmentId.make("env-b");
  const projA = ProjectId.make("proj-a");
  const projB = ProjectId.make("proj-b");
  const threadId = ThreadId.make("queued");
  appAtomRegistry.set(queued, { text: "already sent on A" });
  drafts.restoreComposerDraft(`${envB}:${threadId}`, "follow-up draft on B", []);
  const draftOnB = {
    threadId,
    environmentId: envB,
    projectId: projB,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, draftOnB);

  const movedBack = retargetNewChatDraft({
    draft: draftOnB,
    fromEnvironmentId: envB,
    toEnvironmentId: envA,
    toProjectId: projA,
  });

  expect(movedBack.environmentId).toBe(envA);
  expect(movedBack.projectId).toBe(projA);
  expect(movedBack.threadId).not.toBe(threadId);
  expect(appAtomRegistry.get(newChatDraftAtom)).toBe(movedBack);
  expect(drafts.readComposerDraft(`${envA}:${movedBack.threadId}`).text).toBe(
    "follow-up draft on B",
  );
  expect(drafts.readComposerDraft(`${envB}:${threadId}`).text).toBe("");
});

it("newChatPickerPopTarget identifies leading New Chat pickers stacked above NewChat", () => {
  expect(
    newChatPickerPopTarget(
      [
        { key: "sidebar", name: "Home" },
        { key: "new-chat", name: "NewChat" },
        { key: "picker-1", name: "NewChatProject" },
        { key: "picker-2", name: "NewChatEnvironment" },
      ],
      "new-chat",
    ),
  ).toEqual({ count: 2, topKey: "picker-2", coversTop: true });

  expect(
    newChatPickerPopTarget(
      [
        { key: "sidebar", name: "Home" },
        { key: "new-chat", name: "NewChat" },
        { key: "picker-1", name: "NewChatProject" },
        { key: "add-1", name: "AddProject" },
      ],
      "new-chat",
    ),
  ).toEqual({ count: 1, topKey: "picker-1", coversTop: false });

  expect(
    newChatPickerPopTarget(
      [
        { key: "sidebar", name: "Home" },
        { key: "new-chat", name: "NewChat" },
        { key: "files", name: "ThreadFiles" },
      ],
      "new-chat",
    ),
  ).toBeNull();

  expect(
    newChatPickerPopTarget(
      [
        { key: "sidebar", name: "Home" },
        { key: "new-chat", name: "NewChat" },
      ],
      "new-chat",
    ),
  ).toBeNull();
});

it("openUnsentNewChat restores persisted model and permission mode when live settings were cleared", () => {
  const envA = EnvironmentId.make("env-unsent-restore");
  const projA = ProjectId.make("proj-unsent-restore");
  const threadId = ThreadId.make("thread-unsent-restore");
  const target = {
    threadId,
    environmentId: envA,
    projectId: projA,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  drafts.setNewChatTarget(target, {
    modelSelection: lastUsed,
    runtimeMode: "approval-required",
    attachments: [photo],
  });
  appAtomRegistry.set(settingsAtomFor(`${envA}:${threadId}`), {});

  openUnsentNewChat(target);

  expect(appAtomRegistry.get(newChatDraftAtom)).toBe(target);
  expect(appAtomRegistry.get(settingsAtomFor(`${envA}:${threadId}`))).toEqual({
    modelSelection: lastUsed,
    runtimeMode: "approval-required",
  });
});

it("selectNewChatProject migrates shared content and empty-draft permission choices across machines", () => {
  const envA = EnvironmentId.make("env-share-a");
  const envB = EnvironmentId.make("env-share-b");
  const envC = EnvironmentId.make("env-share-c");
  const projC = ProjectId.make("proj-share-c");
  const threadId = ThreadId.make("thread-share-migrate");
  saved.config = {
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [
          { slug: "fable", name: "Fable", isCustom: false, isDefault: true, capabilities: null },
        ],
      },
    ],
  };
  // User chose approval-required before typing, switched to envB (no projects), then received a share on envB.
  appAtomRegistry.set(settingsAtomFor(`${envA}:${threadId}`), {
    modelSelection: lastUsed,
    runtimeMode: "approval-required",
  });
  appAtomRegistry.set(newChatDraftAtom, {
    threadId,
    environmentId: envB,
    contentEnvironmentIds: [envA],
    projectId: null,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  });
  drafts.setComposerDraftText(`${envB}:${threadId}`, "Shared text");
  saved.attachmentsByKey.set(`${envB}:${threadId}`, [photo]);

  selectNewChatProject(envC, projC);

  expect(appAtomRegistry.get(settingsAtomFor(`${envC}:${threadId}`))).toEqual({
    modelSelection: lastUsed,
    runtimeMode: "approval-required",
  });
  expect(appAtomRegistry.get(settingsAtomFor(`${envA}:${threadId}`))).toEqual({});
  expect(drafts.readComposerDraft(`${envC}:${threadId}`)).toMatchObject({
    text: "Shared text",
    newChat: { environmentId: envC, projectId: projC },
  });
  expect(drafts.readComposerDraft(`${envB}:${threadId}`).text).toBe("");

  // Even without contentEnvironmentIds, selecting a project on another machine migrates shared content.
  const threadId2 = ThreadId.make("thread-share-direct");
  appAtomRegistry.set(newChatDraftAtom, {
    threadId: threadId2,
    environmentId: envB,
    projectId: null,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  });
  drafts.setComposerDraftText(`${envB}:${threadId2}`, "Direct share");
  saved.attachmentsByKey.set(`${envB}:${threadId2}`, [photo]);

  selectNewChatProject(envC, projC);

  expect(drafts.readComposerDraft(`${envC}:${threadId2}`).text).toBe("Direct share");
  expect(drafts.readComposerDraft(`${envB}:${threadId2}`).text).toBe("");
});

it("switchNewChatEnvironmentWithoutProject defers moving shares until a project is picked and preserves order", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const envC = EnvironmentId.make("env-c");
  const projA = ProjectId.make("proj-a");
  const projC = ProjectId.make("proj-c");
  const threadId = ThreadId.make("thread-share-migrate");
  drafts.setComposerDraftText(`${envA}:${threadId}`, "Original on A");
  drafts.setComposerDraftText(`${envB}:${threadId}`, "Share on B");
  saved.attachmentsByKey.set(`${envB}:${threadId}`, [photo]);
  const draftOnB = {
    threadId,
    environmentId: envB,
    contentEnvironmentIds: [envA],
    projectId: null,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, draftOnB);

  switchNewChatEnvironmentWithoutProject({
    draft: draftOnB,
    fromEnvironmentId: envB,
    toEnvironmentId: envC,
  });

  // Switching to C without picking a project must not move or upload B's share to C.
  expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
    threadId,
    environmentId: envC,
    contentEnvironmentIds: [envA, envB],
    projectId: null,
  });
  expect(drafts.readComposerDraft(`${envB}:${threadId}`).text).toBe("Share on B");
  expect(drafts.readComposerDraft(`${envC}:${threadId}`).text).toBe("");
  expect(saved.attachmentsByKey.get(`${envC}:${threadId}`)).toBeUndefined();

  selectNewChatProject(envC, projC);

  expect(drafts.readComposerDraft(`${envC}:${threadId}`).text).toBe("Original on A\n\nShare on B");
  expect(drafts.readComposerDraft(`${envB}:${threadId}`).text).toBe("");
  expect(saved.attachmentsByKey.get(`${envC}:${threadId}`)).toEqual([photo]);

  // Returning to A and picking a project there also keeps original text ahead of the later share
  // and preserves A's saved composer settings instead of overwriting them with empty B settings.
  const threadIdReturn = ThreadId.make("thread-share-return");
  appAtomRegistry.set(settingsAtomFor(`${envA}:${threadIdReturn}`), {
    modelSelection: lastUsed,
    runtimeMode: "approval-required",
  });
  drafts.setComposerDraftText(`${envA}:${threadIdReturn}`, "Original on A");
  drafts.setComposerDraftText(`${envB}:${threadIdReturn}`, "Share on B");
  saved.attachmentsByKey.set(`${envB}:${threadIdReturn}`, [photo]);
  const draftReturn = {
    threadId: threadIdReturn,
    environmentId: envB,
    contentEnvironmentIds: [envA],
    projectId: null,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, draftReturn);
  switchNewChatEnvironmentWithoutProject({
    draft: draftReturn,
    fromEnvironmentId: envB,
    toEnvironmentId: envC,
  });
  selectNewChatProject(envA, projA);
  expect(appAtomRegistry.get(settingsAtomFor(`${envA}:${threadIdReturn}`))).toEqual({
    modelSelection: lastUsed,
    runtimeMode: "approval-required",
  });
  expect(drafts.readComposerDraft(`${envA}:${threadIdReturn}`).text).toBe(
    "Original on A\n\nShare on B",
  );
  expect(saved.attachmentsByKey.get(`${envC}:${threadIdReturn}`)).toBeUndefined();
  expect(saved.attachmentsByKey.get(`${envA}:${threadIdReturn}`)).toEqual([photo]);
});

it("selectNewChatProject allocates a fresh threadId when the target machine already started it", () => {
  const envA = EnvironmentId.make("env");
  const projA = ProjectId.make("proj-a");
  const threadId = ThreadId.make("queued");
  appAtomRegistry.set(queued, { text: "already sent on A" });
  appAtomRegistry.set(newChatDraftAtom, {
    threadId,
    environmentId: envA,
    projectId: null,
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  });

  selectNewChatProject(envA, projA);

  const next = appAtomRegistry.get(newChatDraftAtom);
  expect(next?.environmentId).toBe(envA);
  expect(next?.projectId).toBe(projA);
  expect(next?.threadId).not.toBe(threadId);
});
