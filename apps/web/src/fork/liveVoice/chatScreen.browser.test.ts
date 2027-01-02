import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

import { readChatScreen, registerChatTimeline } from "./chatScreen";

const desktop = await vi.hoisted(async () => {
  const state = { setHidden: (_hidden: boolean): void => {} };
  Object.assign(window, {
    desktopBridge: {
      onWindowHiddenStateChange: (listener: (hidden: boolean) => void) => {
        state.setHidden = listener;
      },
    },
  });
  await import("../../lib/documentActivity");
  delete window.desktopBridge;
  return state;
});

const target = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

it("reads only the text that the chat displays, and nothing once it is covered", () => {
  const page = document.createElement("div");
  const line = (text: string) => `<div style="height:20px">${text}</div>`;
  page.innerHTML = `<div data-chat-column style="position:fixed;inset:0 auto auto 0;width:400px;height:300px;font:16px/20px monospace">
    <div id="scroll" style="height:300px;overflow:auto">
      <div data-timeline-row-id="1" data-timeline-row-kind="message">${line("zero")}<div style="height:20px;overflow:hidden">${line("folded")}${line("rest")}</div><div style="height:20px;width:5ch;overflow:auto;white-space:pre"><i style="display:inline-block;width:8ch">code</i><i>aside</i></div><p style="margin:0;width:10ch">one two   three four five six</p></div>
      <div data-timeline-row-id="2" data-timeline-row-kind="work">${line("tool call")}</div>
      <div data-timeline-row-id="3" data-timeline-row-kind="spoken-message"><span style="position:absolute;width:1px;height:1px;overflow:hidden">label</span><button style="opacity:0">Copy</button><b>bo</b>ld <i>end</i>${line("")}${line("behind composer")}<div style="height:600px"></div>${line("last")}</div>
    </div>
    <div data-chat-composer-stack="true" style="position:absolute;top:170px;height:130px;width:100%">draft</div>
  </div>`;
  document.body.append(page);
  const scroll = page.querySelector<HTMLElement>("#scroll")!;
  const unregister = registerChatTimeline(scroll, () => scopedThreadKey(target));
  const read = () => {
    const screen = readChatScreen(target);
    return { ...screen, visibleText: screen?.visibleText?.replace(/\s+/gu, " ") };
  };
  try {
    expect(read()).toEqual({
      shows: "earlier",
      visibleText: "zero folded code one two three four five six bold end",
    });
    // Four lines of the first message are above the top edge now.
    scroll.scrollTop = 80;
    expect(read().visibleText).toMatch(/^three four five six bold end/);
    scroll.scrollTop = scroll.scrollHeight;
    expect(read().shows).toBe("latest");

    const panel = document.createElement("div");
    panel.style.cssText = "position:fixed;inset:0;background:white";
    page.append(panel);
    expect(readChatScreen(target)).toEqual({ shows: "nothing" });
    panel.remove();
    // A minimized desktop window still reads as visible while a thread pop-out is open.
    desktop.setHidden(true);
    expect(readChatScreen(target)).toEqual({ shows: "nothing" });
    desktop.setHidden(false);
    expect(read().shows).toBe("latest");
    expect(
      readChatScreen({ ...target, environmentId: EnvironmentId.make("another machine") }),
    ).toEqual({ shows: "nothing" });
  } finally {
    unregister();
    page.remove();
  }
});

it("excludes text covered by a floating preview or clipped horizontally in a code block", () => {
  const page = document.createElement("div");
  page.innerHTML = `<div data-chat-column style="position:fixed;inset:0 auto auto 0;width:400px;height:200px;font:16px/20px monospace">
    <div id="scroll" style="height:200px;overflow:auto">
      <div data-timeline-row-id="1" data-timeline-row-kind="message">
        <div style="height:40px">top visible text</div>
        <pre id="code" style="margin:0;height:40px;width:6ch;overflow:auto;white-space:pre">0123456789HIDDEN\nabcdefghijSECRET</pre>
        <div style="height:40px">middle text</div>
        <div style="height:80px">lower hidden behind preview</div>
      </div>
    </div>
  </div>`;
  document.body.append(page);
  const scroll = page.querySelector<HTMLElement>("#scroll")!;
  const code = page.querySelector<HTMLElement>("#code")!;
  const unregister = registerChatTimeline(scroll, () => scopedThreadKey(target));
  const host = document.createElement("div");
  host.style.display = "contents";
  const preview = document.createElement("div");
  preview.style.cssText =
    "position:fixed;left:0;top:100px;width:400px;height:100px;background:white";
  host.append(preview);
  document.body.append(host);
  try {
    const first = readChatScreen(target).visibleText?.replace(/\s+/gu, " ") ?? "";
    expect(first).toContain("top visible text");
    expect(first).toContain("012345");
    expect(first).not.toContain("HIDDEN");
    expect(first).not.toContain("SECRET");
    expect(first).not.toContain("lower hidden behind preview");

    code.scrollLeft = code.scrollWidth;
    const scrolled = readChatScreen(target).visibleText?.replace(/\s+/gu, " ") ?? "";
    expect(scrolled).toContain("HIDDEN");
    expect(scrolled).toContain("SECRET");
    expect(scrolled).not.toContain("012345");
    expect(scrolled).not.toContain("lower hidden behind preview");

    host.style.display = "block";
    host.style.height = "0px";
    const portaled = readChatScreen(target).visibleText?.replace(/\s+/gu, " ") ?? "";
    expect(portaled).toContain("top visible text");
    expect(portaled).not.toContain("lower hidden behind preview");
  } finally {
    unregister();
    host.remove();
    page.remove();
  }
});

it("excludes text behind edge-anchored and between-grid floating overlays", () => {
  const page = document.createElement("div");
  page.innerHTML = `<div data-chat-column style="position:fixed;inset:0 auto auto 0;width:400px;height:200px;font:16px/20px monospace">
    <div id="scroll" style="height:200px;overflow:auto">
      <div data-timeline-row-id="1" data-timeline-row-kind="message">
        <div style="height:40px">FRONT MIDDLEWORD RIGHTWORD</div>
        <div style="height:70px"><span style="display:inline-block;width:110px">before</span><span id="mid-word">COVERED</span> after</div>
        <div style="height:40px"><span style="display:inline-block;width:100px"></span><span id="adj-visible">ab</span><span id="adj-covered">cd</span></div>
        <div style="height:200px"></div>
      </div>
    </div>
  </div>`;
  document.body.append(page);
  const scroll = page.querySelector<HTMLElement>("#scroll")!;
  const midRect = page.querySelector<HTMLElement>("#mid-word")!.getBoundingClientRect();
  const adjRect = page.querySelector<HTMLElement>("#adj-covered")!.getBoundingClientRect();
  const unregister = registerChatTimeline(scroll, () => scopedThreadKey(target));
  const leftPanel = document.createElement("div");
  leftPanel.style.cssText = "position:fixed;left:0;top:0;width:60px;height:200px;background:white";
  const midCard = document.createElement("div");
  midCard.style.cssText = `position:fixed;left:${midRect.left}px;top:${midRect.top}px;width:${midRect.width}px;height:${midRect.height}px;background:white`;
  const adjCard = document.createElement("div");
  adjCard.style.cssText = `position:fixed;left:${adjRect.left}px;top:${adjRect.top}px;width:${adjRect.width}px;height:${adjRect.height}px;background:white`;
  document.body.append(leftPanel, midCard, adjCard);
  try {
    const shown = readChatScreen(target).visibleText?.replace(/\s+/gu, " ") ?? "";
    expect(shown).not.toContain("FRONT");
    expect(shown).toContain("MIDDLEWORD");
    expect(shown).toContain("RIGHTWORD");
    expect(shown).not.toContain("COVERED");
    expect(shown).toContain("after");
    expect(shown).toContain("ab");
    expect(shown).not.toContain("cd");

    // Partly clip the first line vertically while keeping its character centers inside the band.
    scroll.scrollTop = 4;
    expect(scroll.scrollTop).toBe(4);
    const clipped = readChatScreen(target).visibleText?.replace(/\s+/gu, " ") ?? "";
    expect(clipped).not.toContain("FRONT");
    expect(clipped).toContain("MIDDLEWORD");
    expect(clipped).not.toContain("COVERED");
    expect(clipped).toContain("ab");
    expect(clipped).not.toContain("cd");
  } finally {
    unregister();
    leftPanel.remove();
    midCard.remove();
    adjCard.remove();
    page.remove();
  }
});

it("clips right-to-left text horizontally according to rendered glyph positions", () => {
  const page = document.createElement("div");
  page.innerHTML = `<div data-chat-column style="position:fixed;inset:0 auto auto 0;width:400px;height:120px;font:16px/20px monospace">
    <div id="scroll" style="height:120px;overflow:auto">
      <div data-timeline-row-id="1" data-timeline-row-kind="message">
        <div id="rtl" dir="rtl" style="height:30px;width:5ch;overflow:auto;white-space:pre">אבגדהוזחטי</div>
      </div>
    </div>
  </div>`;
  document.body.append(page);
  const scroll = page.querySelector<HTMLElement>("#scroll")!;
  const unregister = registerChatTimeline(scroll, () => scopedThreadKey(target));
  try {
    const shown = readChatScreen(target).visibleText?.replace(/\s+/gu, " ") ?? "";
    expect(shown).toContain("אבג");
    expect(shown).not.toContain("חטי");
  } finally {
    unregister();
    page.remove();
  }
});
