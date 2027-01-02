import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { type ThreadPopout, useThreadPopoutStore } from "../../threadPopoutStore";
import { notifyTerminalSelection, observeScreenSelection } from "./screenSelection";

it("reports settled selections in the page, a panel's own tree and a terminal, but not typing", async () => {
  const page = document.createElement("div");
  page.innerHTML = `<p>plain <b>words</b></p><div id="panel"></div><textarea>my draft</textarea>`;
  document.body.append(page);
  const tree = page.querySelector("#panel")!.attachShadow({ mode: "open" });
  tree.innerHTML = `<pre><code>first_line</code>\nsecond_line</pre>`;
  const terminal = {};
  notifyTerminalSelection(terminal, () => "selected earlier");
  const reported: Array<string> = [];
  const observer = observeScreenSelection((_source, text) => reported.push(text));
  const settled = async (action: () => unknown, text: string) => {
    await action();
    await expect.poll(() => reported.at(-1)).toBe(text);
  };
  try {
    expect(reported).toEqual(["selected earlier", ""]);
    notifyTerminalSelection(terminal, null);

    await settled(() => userEvent.dblClick(page.querySelector("b")!), "words");
    await settled(() => userEvent.dblClick(tree.querySelector("code")!), "first_line");

    await settled(() => notifyTerminalSelection(terminal, () => "$ npm test"), "$ npm test");
    await settled(() => notifyTerminalSelection(terminal, () => ""), "");

    await settled(() => userEvent.tripleClick(page.querySelector("textarea")!), "");

    // A drag still in progress is not a selection yet, even when speech is sent.
    const count = reported.length;
    page.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    const changed = new Promise((resolve) =>
      document.addEventListener("selectionchange", resolve, { once: true }),
    );
    getSelection()!.selectAllChildren(page.querySelector("p")!);
    await changed;
    observer.flush();
    expect(reported).toHaveLength(count);
    page.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    observer.flush();
    expect(reported.at(-1)).toBe("plain words");
  } finally {
    observer.stop();
    page.remove();
  }
});

it("ignores selections from other environments' terminals and pop-out windows", async () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const popoutWindow = frame.contentWindow!;
  popoutWindow.document.body.innerHTML = `<p id="other">foreign secret</p>`;
  const terminalA = {};
  const terminalB = {};
  notifyTerminalSelection(terminalA, () => "local terminal", envA);
  notifyTerminalSelection(terminalB, () => "remote terminal", envB);

  useThreadPopoutStore.setState((state) => ({
    ...state,
    popouts: [
      ...state.popouts,
      {
        key: `${envB}/thread-b`,
        name: "popout-b",
        threadRef: { environmentId: envB, threadId: ThreadId.make("thread-b") },
        window: popoutWindow,
        chat: popoutWindow.document.body,
        popups: popoutWindow.document.body,
        ChatView: (() => null) as unknown as ThreadPopout["ChatView"],
        stopMirroringStyles: () => {},
      },
    ],
  }));

  const reported: Array<string> = [];
  const observer = observeScreenSelection((_source, text) => reported.push(text), {
    environmentId: envA,
  });
  try {
    expect(reported).toContain("local terminal");
    expect(reported).not.toContain("remote terminal");

    popoutWindow.getSelection()!.selectAllChildren(popoutWindow.document.querySelector("#other")!);
    popoutWindow.document.dispatchEvent(new Event("selectionchange"));
    observer.flush();
    expect(reported).not.toContain("foreign secret");

    observer.setTarget?.({ environmentId: envB });
    expect(reported).toContain("remote terminal");
    expect(reported).toContain("foreign secret");

    // Unwatching a window mid-pointer-press must clear its press lock so later flushes still fire.
    popoutWindow.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    observer.setTarget?.({ environmentId: envA });
    expect(reported.at(-1)).toBe("local terminal");
    notifyTerminalSelection(terminalA, () => "after switch", envA);
    observer.flush();
    expect(reported.at(-1)).toBe("after switch");

    // Switching environments while the main window holds pointerdown still clears old sources,
    // while holding in-progress drags (including terminal drags) until release.
    observer.setTarget?.({ environmentId: envB });
    const countBeforeSwitch = reported.length;
    window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    observer.setTarget?.({ environmentId: envA });
    expect(reported.slice(countBeforeSwitch)).toContain("");
    notifyTerminalSelection(terminalA, () => "mid-drag terminal", envA);
    observer.flush();
    expect(reported.slice(countBeforeSwitch)).not.toContain("mid-drag terminal");
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    observer.flush();
    expect(reported.at(-1)).toBe("mid-drag terminal");
  } finally {
    observer.stop();
    notifyTerminalSelection(terminalA, null);
    notifyTerminalSelection(terminalB, null);
    useThreadPopoutStore.setState((state) => ({
      ...state,
      popouts: state.popouts.filter((popout) => popout.name !== "popout-b"),
    }));
    frame.remove();
  }
});
