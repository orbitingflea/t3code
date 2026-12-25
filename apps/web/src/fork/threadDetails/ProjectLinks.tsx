import { AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import { ExternalLinkIcon, FileTextIcon, PlusIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState, type FormEvent, type KeyboardEvent } from "react";

import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "../../components/chat/threadDetailsPanelStyles";
import {
  getProjectFileQueryAtom,
  useProjectFileQuery,
} from "../../components/files/projectFilesQueryState";
import { dockFloatingPreviewInPanel } from "../../components/preview/agentOpenedPreviews";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useWorkspaceMutationRefresh } from "../../hooks/useWorkspaceMutationRefresh";
import { subscribeDocumentReturn } from "../../lib/documentActivity";
import { cn } from "../../lib/utils";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  PROJECT_LINKS_FILE_PATH,
  parseProjectLinksFile,
  type ProjectLinksFile,
} from "./projectLinks.logic";
import { useProjectLinksCopy } from "./projectLinksCopy";

const ROW_LABEL_CLASS = cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS);

type LinksFileEdit = (file: ProjectLinksFile) => ReturnType<ProjectLinksFile["add"]>;

/** The workspace's pinned links; mount one instance per workspace. */
export function ProjectLinks(props: {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string;
  readonly workspaceMutationId: string | null;
}) {
  const { threadRef, cwd, workspaceMutationId } = props;
  const { environmentId } = threadRef;
  const copy = useProjectLinksCopy();
  const canEdit = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const writeProjectFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const query = useProjectFileQuery(environmentId, cwd, PROJECT_LINKS_FILE_PATH);
  useWorkspaceMutationRefresh({
    mutationId: workspaceMutationId,
    refresh: query.refresh,
    resourceKey: `file:${environmentId}:${cwd}:${PROJECT_LINKS_FILE_PATH}`,
  });

  const refreshUnlessPending = useEffectEvent(() => {
    if (!query.isPending) query.refresh();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reloads a file that other programs edit when the popover opens or the window regains focus
  useEffect(() => {
    refreshUnlessPending();
    return subscribeDocumentReturn(() => refreshUnlessPending());
  }, []);

  const [draft, setDraft] = useState<{ readonly target: string; readonly label: string } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const file = parseProjectLinksFile(query.data?.contents ?? null, cwd);

  const dismissPopover = () => {
    useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", false);
  };

  const openFile = (path: string) => {
    useRightPanelStore.getState().openFile(threadRef, workspaceRelativeFilePath(path, cwd) ?? path);
    dockFloatingPreviewInPanel(rightPanelHostRef(threadRef));
    dismissPopover();
  };

  const updateDraft = (next: typeof draft) => {
    setDraft(next);
    setError(null);
  };

  /** Edits the file as it is on disk now and returns what went wrong, or null. */
  const saveEdit = async (edit: LinksFileEdit): Promise<string | null> => {
    const read = await executeAtomQuery(
      appAtomRegistry,
      getProjectFileQueryAtom(environmentId, cwd, PROJECT_LINKS_FILE_PATH),
      { refresh: true, reportFailure: false, signal: AbortSignal.timeout(15_000) },
    );
    if (read._tag !== "Success") return copy.saveFailed;
    const current = read.value.exists === false ? null : read.value.contents;
    const currentFile = parseProjectLinksFile(current, cwd);
    if (currentFile === null) return copy.saveFailed;
    const edited = edit(currentFile);
    if (!edited.ok) return copy.validationErrors[edited.reason];
    const written = await writeProjectFile({
      environmentId,
      input: {
        cwd,
        relativePath: PROJECT_LINKS_FILE_PATH,
        contents: edited.contents,
        ...(current === null ? {} : { ifRevisions: [fileContentRevision(current)] }),
      },
    });
    query.refresh();
    return written._tag === "Success" ? null : copy.saveFailed;
  };

  const runEdit = async (edit: LinksFileEdit): Promise<boolean> => {
    setIsSaving(true);
    setError(null);
    const failure = await saveEdit(edit);
    setIsSaving(false);
    setError(failure);
    return failure === null;
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (draft === null) return;
    if (await runEdit((current) => current.add(draft.target, draft.label))) setDraft(null);
  };

  const handleFormKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    updateDraft(null);
  };

  const errorMessage =
    error === null ? null : (
      <p
        role="alert"
        className={cn("text-2xs text-destructive", draft === null ? "px-2.5 pt-1" : "px-0.5")}
      >
        {error}
      </p>
    );

  if (file === null) {
    return (
      <ThreadDetailsControl
        size="xs"
        variant="ghost"
        tone="muted"
        title={PROJECT_LINKS_FILE_PATH}
        onClick={() => openFile(PROJECT_LINKS_FILE_PATH)}
      >
        <TriangleAlertIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
        <span className={ROW_LABEL_CLASS}>{copy.invalidFile}</span>
      </ThreadDetailsControl>
    );
  }

  return (
    <>
      {file.links.length > 0 ? (
        <div className="my-1 border-t border-border/50" aria-hidden="true" />
      ) : null}

      {file.links.map((link) => {
        const isFile = link.kind === "file";
        const Icon = isFile ? FileTextIcon : ExternalLinkIcon;
        return (
          <div
            key={link.target}
            className={canEdit ? THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS : undefined}
          >
            <ThreadDetailsControl
              size="xs"
              variant="ghost"
              part={canEdit ? "primary" : "row"}
              title={link.target}
              {...(isFile
                ? { onClick: () => openFile(link.target) }
                : {
                    render: <a href={link.target} target="_blank" rel="noopener noreferrer" />,
                    onClick: dismissPopover,
                  })}
            >
              <Icon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
              <span className={ROW_LABEL_CLASS}>{link.label}</span>
            </ThreadDetailsControl>
            {canEdit ? (
              <>
                <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
                <ThreadDetailsControl
                  size="xs"
                  variant="ghost"
                  part="secondary"
                  disabled={isSaving}
                  aria-label={copy.removeLinkAria(link.label)}
                  title={copy.removeLinkAria(link.label)}
                  onClick={() => void runEdit((current) => current.remove(link.target))}
                >
                  <XIcon
                    className="size-3.5 text-muted-foreground opacity-0 transition-opacity group-hover/details-split:opacity-100 group-focus-within/details-split:opacity-100 pointer-coarse:opacity-100"
                    aria-hidden
                  />
                </ThreadDetailsControl>
              </>
            ) : null}
          </div>
        );
      })}

      {canEdit && draft === null ? (
        <ThreadDetailsControl
          size="xs"
          variant="ghost"
          tone="muted"
          onClick={() => updateDraft({ target: "", label: "" })}
        >
          <PlusIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
          <span className={ROW_LABEL_CLASS}>{copy.addLink}</span>
        </ThreadDetailsControl>
      ) : null}

      {canEdit && draft !== null ? (
        <form
          className="mt-1 flex flex-col gap-1.5 rounded-lg border border-border/65 bg-background/60 p-2"
          onSubmit={(event) => void handleSubmit(event)}
          onKeyDown={handleFormKeyDown}
        >
          <Input
            size="compact"
            value={draft.target}
            onChange={(event) => updateDraft({ ...draft, target: event.target.value })}
            placeholder={copy.targetPlaceholder}
            aria-label={copy.targetLabel}
            autoFocus
            disabled={isSaving}
          />
          <Input
            size="compact"
            value={draft.label}
            onChange={(event) => updateDraft({ ...draft, label: event.target.value })}
            placeholder={copy.namePlaceholder}
            aria-label={copy.nameLabel}
            disabled={isSaving}
          />
          {errorMessage}
          <div className="flex items-center justify-end gap-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={isSaving}
              onClick={() => updateDraft(null)}
            >
              {copy.cancel}
            </Button>
            <Button type="submit" size="xs" disabled={isSaving}>
              {isSaving ? copy.saving : copy.save}
            </Button>
          </div>
        </form>
      ) : null}

      {draft === null ? errorMessage : null}
    </>
  );
}
