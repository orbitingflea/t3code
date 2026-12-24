import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { createRef } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import type { ExpandedImagePreview } from "~/components/chat/ExpandedImagePreview";
import { MessagesTimeline } from "~/components/chat/MessagesTimeline";
import type { TimelineEntry } from "~/session-logic";
import type { ChatFileAttachment } from "~/types";
import { render } from "../../../test/render";

const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const environmentId = EnvironmentId.make("assistant-attachments-env");
const threadId = ThreadId.make("assistant-attachments-thread");
const runId1 = RunId.make("run-1");
const runId2 = RunId.make("run-2");

describe("AssistantMessageAttachments", () => {
  it("renders assistant image preview, file open/download controls, and hides empty body for attachment-only replies", async () => {
    const expanded: ExpandedImagePreview[] = [];
    const openedFiles: ChatFileAttachment[] = [];
    const downloadedFiles: ChatFileAttachment[] = [];

    const entries: TimelineEntry[] = [
      {
        id: "entry-r1",
        kind: "message",
        createdAt: "2026-11-21T00:00:00.000Z",
        message: {
          id: MessageId.make("assistant-msg:r1"),
          runId: runId1,
          role: "assistant",
          text: "Stored report below",
          createdAt: "2026-11-21T00:00:00.000Z",
          updatedAt: "2026-11-21T00:00:01.000Z",
          streaming: false,
          attachments: [
            {
              type: "image",
              id: "att-img-1",
              name: "chart.png",
              mimeType: "image/png",
              sizeBytes: 128,
              previewUrl: PNG_DATA_URL,
            },
            {
              type: "file",
              id: "att-file-1",
              name: "prior-report.txt",
              mimeType: "text/plain",
              sizeBytes: 4,
            },
          ],
        },
      },
      {
        id: "entry-r2",
        kind: "message",
        createdAt: "2026-11-21T00:00:02.000Z",
        message: {
          id: MessageId.make("assistant-msg:r2"),
          runId: runId2,
          role: "assistant",
          text: "",
          createdAt: "2026-11-21T00:00:02.000Z",
          updatedAt: "2026-11-21T00:00:02.000Z",
          streaming: false,
          attachments: [
            {
              type: "image",
              id: "att-img-2",
              name: "only-image.png",
              mimeType: "image/png",
              sizeBytes: 64,
              previewUrl: PNG_DATA_URL,
            },
          ],
        },
      },
    ];

    await using screen = await render(
      <div className="h-[600px] w-[720px]">
        <MessagesTimeline
          listRef={createRef()}
          timelineEntries={entries}
          isWorking={false}
          latestRun={{
            runId: runId2,
            status: "completed",
            startedAt: "2026-11-21T00:00:00.000Z",
            completedAt: "2026-11-21T00:00:02.000Z",
          }}
          turnDiffSummaries={[]}
          runs={[]}
          routeThreadKey={`${environmentId}:${threadId}`}
          activeThreadEnvironmentId={environmentId}
          markdownCwd={undefined}
          resolvedTheme="light"
          timestampFormat="24-hour"
          workspaceRoot={undefined}
          anchorMessageId={null}
          onAnchorReady={() => {}}
          onAnchorSizeChanged={() => {}}
          contentInsetEndAdjustment={0}
          emptyPlaceholderInset={0}
          liveFollowEnabled={false}
          onIsAtEndChange={() => {}}
          onOpenThread={() => {}}
          supportsConversationRollback={false}
          onRevertToTurnCount={() => {}}
          isRevertingCheckpoint={false}
          onImageExpand={(preview) => expanded.push(preview)}
          onFileOpen={(file) => openedFiles.push(file)}
          onFileDownload={(file) => downloadedFiles.push(file)}
        />
      </div>,
    );

    await expect.element(page.getByText("Stored report below")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Preview only-image.png" }))
      .toBeVisible();
    expect(page.getByText("(empty response)").query()).toBeNull();
    expect(screen.container.querySelectorAll('[data-thread-find-text="true"]')).toHaveLength(1);

    await userEvent.click(page.getByRole("button", { name: "Preview chart.png" }));
    expect(expanded).toHaveLength(1);
    expect(expanded[0]?.images[0]?.name).toBe("chart.png");
    expect(expanded[0]?.images[0]?.src).toBe(PNG_DATA_URL);

    await userEvent.click(page.getByRole("button", { name: "Preview prior-report.txt" }));
    expect(openedFiles.map((file) => file.name)).toEqual(["prior-report.txt"]);

    await userEvent.click(page.getByRole("button", { name: "Download prior-report.txt" }));
    expect(downloadedFiles.map((file) => file.name)).toEqual(["prior-report.txt"]);
  });
});
