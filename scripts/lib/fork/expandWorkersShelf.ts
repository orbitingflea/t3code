import type { Locator, Page } from "playwright-core";

export async function expandWorkersShelfForThread(
  page: Page,
  thread: Locator,
  timeoutMs: number,
): Promise<void> {
  const hiddenToggle = page.locator('[data-testid="sidebar-settled-shelf-toggle"]');
  await thread.or(hiddenToggle).first().waitFor({ timeout: timeoutMs });
  if (
    !(await thread.isVisible()) &&
    (await hiddenToggle.isVisible()) &&
    (await hiddenToggle.getAttribute("aria-expanded")) === "false"
  ) {
    await hiddenToggle.click();
  }
}
