import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueTrackerConnectionList } from "@t3tools/contracts/issue";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, msg } from "gt-react";

import {
  isBrowserSettingsReadError,
  openUrlInPreview,
  type OpenPreviewMutation,
} from "~/browser/openFileInPreview";
import { isPreviewAvailableFor } from "~/browser/previewRuntime";
import { recordVisitForThread } from "~/browserHistoryStore";
import { reportMarkdownActionFailure } from "~/components/chat/markdownActionFailure";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { getClientSettings } from "~/hooks/useSettings";
import { issueLinkTarget, type useOpenIssueLink } from "~/lib/openIssueLink";
import {
  pullRequestLinkPanelTarget,
  type useOpenChangeRequestLink,
} from "~/lib/openPullRequestLink";
import { applyPreviewServerSnapshot } from "~/previewStateStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProjects, readThreadShell } from "~/state/entities";
import { rightPanelHostRef, startPanelOpen, useRightPanelStore } from "~/rightPanelStore";
import { readPrimaryEnvironmentId } from "~/state/environments";
import { environmentPresentations } from "~/state/presentation";

import { canShowBoardRefInPanel, showBoardRef } from "../whiteboard/boardChannel";
import { anchorPanelLink, openedSync, PLAIN_CLICK } from "./linkSources";
import type { OpenedSurface, PanelLink } from "./panelLinkDrag";

/** The pull request opener's own panel check (`useOpenChangeRequestLink`), read at dragstart. */
function pullRequestInPanel(url: string, threadRef: ScopedThreadRef): boolean {
  return (
    getClientSettings().pullRequestLinksOpenInApp &&
    pullRequestLinkPanelTarget({
      url,
      environmentId: threadRef.environmentId,
      projectId: readThreadShell(threadRef)?.projectId,
      primaryEnvironmentId: readPrimaryEnvironmentId(),
      lendHostProject: true,
    }) !== null
  );
}

/** The issue opener's own check (`useOpenIssueLink`), read at dragstart. */
function issueInPanel(
  url: string,
  environmentId: EnvironmentId,
  trackers: IssueTrackerConnectionList | undefined,
): boolean {
  const serverConfigs = appAtomRegistry.get(environmentPresentations.serverConfigsAtom);
  return (
    issueLinkTarget({ url, environmentId, serverConfigs, projects: readProjects(), trackers }) !==
    null
  );
}

async function openDroppedUrlInPreview(
  threadRef: ScopedThreadRef,
  url: string,
  openPreview: OpenPreviewMutation<unknown>,
  signal?: AbortSignal,
): Promise<OpenedSurface> {
  if (signal?.aborted) return null;
  const panelRef = rightPanelHostRef(threadRef);
  const openPanel = startPanelOpen();
  const captured: { snapshot: PreviewSessionSnapshot | null } = { snapshot: null };
  const result = await openUrlInPreview({
    threadRef: panelRef,
    url,
    background: true,
    openPreview: async (request) => {
      if (signal?.aborted) return AsyncResult.failure(Cause.interrupt());
      const res = await openPreview(request);
      if (res._tag === "Success") captured.snapshot = res.value;
      return res;
    },
  });
  if (result._tag === "Success") {
    recordVisitForThread(threadRef, url);
    if (signal?.aborted || captured.snapshot === null) return null;
    const { snapshot } = captured;
    applyPreviewServerSnapshot(panelRef, snapshot);
    return openedSync(panelRef, () =>
      openPanel(() => useRightPanelStore.getState().openBrowser(panelRef, snapshot.tabId)),
    );
  }
  if (!isAtomCommandInterrupted(result) && !signal?.aborted) {
    const error = squashAtomCommandFailure(result);
    if (isBrowserSettingsReadError(error)) {
      const title = (await getMessages())(msg("Unable to open link in browser"));
      if (!signal?.aborted) {
        toastManager.add(stackedThreadToast({ type: "error", title, description: error.message }));
      }
    }
    reportMarkdownActionFailure({ operation: "open-link-in-preview", target: url }, result.cause);
  }
  return null;
}

/** A chat renderer's anchors, as panel links built at dragstart with the click's own openers. */
export function chatAnchorPanelLinks(input: {
  readonly threadRef: ScopedThreadRef | undefined;
  readonly canOperatePreview: boolean;
  readonly issueTrackers: IssueTrackerConnectionList | undefined;
  readonly openChangeRequestLink: ReturnType<typeof useOpenChangeRequestLink>;
  readonly openIssueLink: ReturnType<typeof useOpenIssueLink>;
  readonly openPreview: OpenPreviewMutation<unknown>;
}): (href: string | undefined, autolink: string) => PanelLink | null {
  return (href, autolink) => {
    const { threadRef, issueTrackers } = input;
    if (!href || threadRef === undefined) return null;
    const { environmentId } = threadRef;
    return anchorPanelLink({
      href,
      threadRef,
      autolink,
      boardInPanel: () => canShowBoardRefInPanel(threadRef),
      showBoard: () => showBoardRef(href, threadRef),
      changeRequestInPanel: () =>
        pullRequestInPanel(href, threadRef) || issueInPanel(href, environmentId, issueTrackers),
      canOpenInPreview: input.canOperatePreview && isPreviewAvailableFor(environmentId),
      openChangeRequest: () =>
        input.openChangeRequestLink(PLAIN_CLICK, href, undefined, environmentId) ||
        input.openIssueLink(PLAIN_CLICK, href, environmentId, issueTrackers),
      openInPreview: (signal) =>
        openDroppedUrlInPreview(threadRef, href, input.openPreview, signal),
    });
  };
}
