import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";
import { Sidebar, SidebarProvider, SidebarTrigger } from "../components/ui/sidebar";

describe("Mobile Sidebar close zone", () => {
  it("leaves at least a 44px outside close target on phone viewports and dismisses when tapped", async () => {
    await page.viewport(390, 844);
    await using screen = await render(
      <SidebarProvider defaultOpen={false}>
        <Sidebar collapsible="offcanvas" side="left">
          <div>Threads list</div>
        </Sidebar>
        <SidebarTrigger />
      </SidebarProvider>,
      { router: false /* no routes involved */ },
    );

    const trigger = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-trigger"]')!;
    await userEvent.click(trigger);

    const drawerText = page.getByText("Threads list");
    await expect.element(drawerText).toBeVisible();

    const popup = document.querySelector<HTMLElement>('[data-slot="sidebar"][data-mobile="true"]')!;
    await expect
      .poll(() => Math.round(window.innerWidth - popup.getBoundingClientRect().right))
      .toBeGreaterThanOrEqual(44);

    const tapX = Math.round(window.innerWidth - 24);
    const tapY = 400;
    const hit = document.elementFromPoint(tapX, tapY);
    expect(hit).not.toBeNull();
    expect(popup.contains(hit)).toBe(false);

    await userEvent.click(hit!, { position: { x: tapX, y: tapY } });

    await expect.element(drawerText).not.toBeVisible();
  });

  it("caps mobile drawer width on tablet viewports under the md breakpoint", async () => {
    await page.viewport(760, 800);
    await using screen = await render(
      <SidebarProvider defaultOpen={false}>
        <Sidebar collapsible="offcanvas" side="left">
          <div>Tablet threads list</div>
        </Sidebar>
        <SidebarTrigger />
      </SidebarProvider>,
      { router: false /* no routes involved */ },
    );

    const trigger = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-trigger"]')!;
    await userEvent.click(trigger);

    await expect.element(page.getByText("Tablet threads list")).toBeVisible();

    const popup = document.querySelector<HTMLElement>('[data-slot="sidebar"][data-mobile="true"]')!;
    await expect
      .poll(() => Math.round(popup.getBoundingClientRect().width))
      .toBeLessThanOrEqual(460);
    expect(
      Math.round(window.innerWidth - popup.getBoundingClientRect().right),
    ).toBeGreaterThanOrEqual(44);
  });
});
