import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";
import { Sheet, SheetPopup } from "../components/ui/sheet";

describe("SheetBackdrop inside an outer Base UI Dialog", () => {
  it("renders the backdrop when open inside a closed outer dialog root and hides it when closed", async () => {
    await using screen = await render(
      <DialogPrimitive.Root open={false}>
        <Sheet open>
          <SheetPopup keepMounted showCloseButton={false} side="right">
            <div>Panel content</div>
          </SheetPopup>
        </Sheet>
      </DialogPrimitive.Root>,
    );

    await expect.element(page.getByText("Panel content")).toBeVisible();
    const backdrop = document.querySelector<HTMLElement>('[data-slot="sheet-backdrop"]');
    expect(backdrop).not.toBeNull();
    expect(backdrop?.hidden).toBe(false);
    expect(getComputedStyle(backdrop!).display).not.toBe("none");

    await screen.rerender(
      <DialogPrimitive.Root open={false}>
        <Sheet open={false}>
          <SheetPopup keepMounted showCloseButton={false} side="right">
            <div>Panel content</div>
          </SheetPopup>
        </Sheet>
      </DialogPrimitive.Root>,
    );

    await expect
      .poll(() => {
        const closedBackdrop = document.querySelector<HTMLElement>('[data-slot="sheet-backdrop"]');
        return (
          closedBackdrop === null ||
          closedBackdrop.hidden ||
          getComputedStyle(closedBackdrop).display === "none"
        );
      })
      .toBe(true);
  });
});
