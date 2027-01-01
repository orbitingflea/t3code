import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { notifyTerminalSelection, observeScreenSelection } from "./screenSelection";

it("reports settled selections in the page, a panel's own tree and a terminal, but not typing", async () => {
  const page = document.createElement("div");
  page.innerHTML = `<p>plain <b>words</b></p><div id="panel"></div><textarea>my draft</textarea>`;
  document.body.append(page);
  const tree = page.querySelector("#panel")!.attachShadow({ mode: "open" });
  tree.innerHTML = `<pre><code>first_line</code>\nsecond_line</pre>`;
  const terminal = {};
  notifyTerminalSelection(terminal, () => "selected earlier");
  const reported: Array<string | undefined> = [];
  const observer = observeScreenSelection((text) => reported.push(text));
  const settled = async (action: () => unknown, text: string | undefined) => {
    await action();
    await expect.poll(() => reported.at(-1)).toBe(text);
  };
  try {
    expect(reported).toEqual(["selected earlier"]);
    notifyTerminalSelection(terminal, null);

    await settled(() => userEvent.dblClick(page.querySelector("b")!), "words");
    await settled(() => userEvent.dblClick(tree.querySelector("code")!), "first_line");

    await settled(() => notifyTerminalSelection(terminal, () => "$ npm test"), "$ npm test");
    await settled(() => notifyTerminalSelection(terminal, () => ""), "first_line");

    await settled(() => userEvent.tripleClick(page.querySelector("textarea")!), undefined);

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
