import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

async function mountDraftHero(draftSlug: string) {
  const draftId = DraftId.make(draftSlug);
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make(`thread-${draftSlug}`),
    });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  return render(<AppRoot router={router} />, { router: false });
}

function getHeadlineElement(): HTMLElement {
  const trigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
  if (!trigger) throw new Error("Missing [data-draft-project-trigger]");
  return trigger.closest<HTMLElement>("h1") ?? trigger;
}

describe("DraftHeroHeadline layout", () => {
  it("never overlaps ChatHeader on short desktop, landscape phone, or mobile keyboard viewports", async () => {
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    await page.viewport(1280, 500);
    await using _app = await mountDraftHero("draft-hero-short-viewports");
    await expect.element(page.getByTestId("composer-editor")).toBeVisible();

    for (const [width, height] of [
      [844, 290],
      [390, 280],
    ] as const) {
      await page.viewport(width, height);
      await expect
        .poll(() => {
          const header = document.querySelector<HTMLElement>("[data-chat-header]");
          const headline = getHeadlineElement();
          if (!header) return -999;
          return Math.round(
            headline.getBoundingClientRect().top - header.getBoundingClientRect().bottom,
          );
        })
        .toBeGreaterThanOrEqual(0);
    }
  });

  it("keeps the heading vertically steady while typing multiline text on a tall viewport", async () => {
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    await page.viewport(1440, 900);
    await using _app = await mountDraftHero("draft-hero-steady-heading");
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();

    const headline = getHeadlineElement();
    const initialTop = headline.getBoundingClientRect().top;
    const composerForm = document.querySelector<HTMLElement>('[data-chat-composer-form="true"]')!;
    const initialComposerHeight = composerForm.getBoundingClientRect().height;

    await userEvent.click(editor);
    await userEvent.type(
      editor,
      "line 1{Shift>}{Enter}{/Shift}line 2{Shift>}{Enter}{/Shift}line 3{Shift>}{Enter}{/Shift}line 4",
    );

    await expect
      .poll(() => composerForm.getBoundingClientRect().height)
      .toBeGreaterThan(initialComposerHeight);

    expect(Math.abs(headline.getBoundingClientRect().top - initialTop)).toBeLessThanOrEqual(1);
  });
});
