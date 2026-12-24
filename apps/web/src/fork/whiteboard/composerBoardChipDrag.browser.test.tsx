import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createRef } from "react";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { ComposerContextActionsContext } from "~/components/composerContextActions";
import {
  type ComposerPromptEditorHandle,
  ComposerPromptEditorTiptap,
} from "~/components/ComposerPromptEditorTiptap";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";

import { render } from "../../../test/render";

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (environmentId: EnvironmentId | null) => environmentId !== null,
}));

const ENV_ID = EnvironmentId.make("env-board-drag");

describe("whiteboard mention chip native file drag", () => {
  it("disables native file drag on board:// mention chips while keeping it on file mention chips", async () => {
    const startFileDrag = vi.fn(async () => true);
    const previousBridge = window.desktopBridge;
    const previousHost = appAtomRegistry.get(hostEnvironmentIdAtom);
    const previousPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");

    window.desktopBridge = {
      ...previousBridge,
      startFileDrag,
    } as unknown as NonNullable<typeof window.desktopBridge>;
    appAtomRegistry.set(hostEnvironmentIdAtom, ENV_ID);
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      get: () => "MacIntel",
    });

    onTestFinished(() => {
      if (previousBridge === undefined) {
        Reflect.deleteProperty(window, "desktopBridge");
      } else {
        window.desktopBridge = previousBridge;
      }
      appAtomRegistry.set(hostEnvironmentIdAtom, previousHost);
      if (previousPlatform) {
        Object.defineProperty(navigator, "platform", previousPlatform);
      } else {
        Reflect.deleteProperty(navigator, "platform");
      }
    });

    const value = "Check [app.ts](src/app.ts) and [Area 1](board://r/1,2,3,4) ";
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ComposerContextActionsContext
          value={{
            environmentId: ENV_ID,
            cwd: "/workspace",
            expandImage: () => {},
            expandVideo: () => {},
            openFile: () => {},
            openMention: () => {},
            openPullRequest: () => {},
          }}
        >
          <ComposerPromptEditorTiptap
            editorRef={createRef<ComposerPromptEditorHandle>()}
            value={value}
            cursor={value.length}
            richTextEnabled
            contextRecords={new Map()}
            skills={[]}
            disabled={false}
            placeholder=""
            onChange={() => {}}
            onPaste={() => {}}
            onCommandKeyDown={() => false}
          />
        </ComposerContextActionsContext>
      </AppAtomRegistryProvider>,
    );

    const fileChip = screen.getByRole("button", { name: "Preview src/app.ts" });
    const boardChip = screen.getByRole("button", { name: "Preview board://r/1,2,3,4" });

    await expect.element(fileChip).toHaveAttribute("draggable", "true");
    await expect.element(boardChip).not.toHaveAttribute("draggable");

    boardChip
      .element()
      .dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    expect(startFileDrag).not.toHaveBeenCalled();

    fileChip
      .element()
      .dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(startFileDrag).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        path: "/workspace/src/app.ts",
      });
    });
  });
});
