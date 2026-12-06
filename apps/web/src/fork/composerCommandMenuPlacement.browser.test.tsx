import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { ComposerCommandMenuLayer } from "~/components/chat/ComposerCommandMenuLayer";
import { render } from "../../test/render";

function mountComposerFixture(options: {
  readonly headerHeight: number;
  readonly composerTop: number;
  readonly composerHeight: number;
}) {
  const column = document.createElement("div");
  column.dataset.chatColumn = "";
  column.style.cssText = "position:fixed;inset:0";

  const header = document.createElement("header");
  header.dataset.chatHeader = "";
  header.style.cssText = `position:fixed;left:0;right:0;top:0;height:${options.headerHeight}px`;

  const form = document.createElement("div");
  form.dataset.chatComposerForm = "true";
  form.style.cssText = `position:fixed;left:16px;right:16px;top:${options.composerTop}px;height:${options.composerHeight}px;--chat-composer-drawer-inset:0rem`;

  const anchor = document.createElement("div");
  form.append(anchor);
  column.append(header, form);
  document.body.append(column);

  return {
    header,
    form,
    anchor,
    [Symbol.dispose]: () => column.remove(),
  };
}

describe("ComposerCommandMenuLayer placement", () => {
  it("clamps above placement below ChatHeader without overlapping it", async () => {
    await page.viewport(1280, 720);
    using fixture = mountComposerFixture({
      headerHeight: 52,
      composerTop: 220,
      composerHeight: 112,
    });

    await using _screen = await render(
      <ComposerCommandMenuLayer anchor={fixture.anchor}>
        <div data-testid="menu-above" style={{ height: 400, overflow: "auto" }}>
          Tall command list
        </div>
      </ComposerCommandMenuLayer>,
      { router: false /* no routes involved */ },
    );

    const menu = document.querySelector<HTMLElement>('[data-testid="menu-above"]')!;
    const headerBottom = fixture.header.getBoundingClientRect().bottom;
    const composerTop = fixture.form.getBoundingClientRect().top;

    expect(Math.round(menu.getBoundingClientRect().top)).toBeGreaterThanOrEqual(
      Math.round(headerBottom),
    );
    expect(Math.round(menu.getBoundingClientRect().bottom)).toBeLessThanOrEqual(
      Math.round(composerTop + 18),
    );
  });

  it("flips below the composer when space above is tight instead of covering the editor", async () => {
    await page.viewport(390, 470);
    using fixture = mountComposerFixture({
      headerHeight: 52,
      composerTop: 100,
      composerHeight: 112,
    });

    await using _screen = await render(
      <ComposerCommandMenuLayer anchor={fixture.anchor}>
        <div data-testid="menu-below" style={{ height: 220, overflow: "auto" }}>
          Command items
        </div>
      </ComposerCommandMenuLayer>,
      { router: false /* no routes involved */ },
    );

    const menu = document.querySelector<HTMLElement>('[data-testid="menu-below"]')!;
    const composerBottom = fixture.form.getBoundingClientRect().bottom;

    expect(Math.round(menu.getBoundingClientRect().top)).toBeGreaterThanOrEqual(
      Math.round(composerBottom),
    );
    expect(Math.round(menu.getBoundingClientRect().bottom)).toBeLessThanOrEqual(window.innerHeight);
  });

  it("keeps upward placement when canOverflowTop is set", async () => {
    await page.viewport(390, 470);
    using fixture = mountComposerFixture({
      headerHeight: 52,
      composerTop: 100,
      composerHeight: 112,
    });

    await using _screen = await render(
      <ComposerCommandMenuLayer anchor={fixture.anchor} canOverflowTop>
        <div data-testid="menu-stash" style={{ height: 140, overflow: "auto" }}>
          Stash entries
        </div>
      </ComposerCommandMenuLayer>,
      { router: false /* no routes involved */ },
    );

    const menu = document.querySelector<HTMLElement>('[data-testid="menu-stash"]')!;
    const composerTop = fixture.form.getBoundingClientRect().top;

    expect(Math.round(menu.getBoundingClientRect().bottom)).toBeLessThanOrEqual(
      Math.round(composerTop + 18),
    );
  });
});
