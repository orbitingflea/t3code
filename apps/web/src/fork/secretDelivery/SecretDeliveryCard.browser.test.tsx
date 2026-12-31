import type { SecretDeliveryItem } from "@t3tools/client-runtime/fork/secret-delivery";
import { IsoDateTime, NodeId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { SecretDeliveryError } from "@t3tools/contracts/fork/secretDelivery";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SecretDeliveryCardView, type SecretDeliveryReadAction } from "./SecretDeliveryCard";

const makeItem = (overrides: Partial<SecretDeliveryItem> = {}): SecretDeliveryItem => ({
  id: TurnItemId.make("turn-item:secret-delivery:1"),
  threadId: ThreadId.make("thread-1"),
  runId: RunId.make("run-1"),
  nodeId: NodeId.make("node-1"),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: "Deploy Token",
  startedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
  completedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
  updatedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
  type: "secret_delivery",
  label: "Deploy Token",
  reason: "Use this token on https://console.example.com/tokens",
  expiresAt: IsoDateTime.make("2099-01-01T00:00:00.000Z"),
  ...overrides,
});

describe("SecretDeliveryCard", () => {
  it("stays masked until revealed and copies without revealing", async () => {
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const readSecret = vi.fn<SecretDeliveryReadAction>(async () => ({
      _tag: "Success",
      value: { values: { "": "sk-secret-123" } },
    }));

    await using _screen = await render(
      <SecretDeliveryCardView
        item={makeItem()}
        visibility="local"
        canRead
        readSecret={readSecret}
      />,
    );

    const input = page.getByLabelText("Deploy Token");
    await expect.element(input).toHaveAttribute("type", "password");
    expect(readSecret).toHaveBeenCalledTimes(0);

    await userEvent.click(page.getByRole("button", { name: "Copy Deploy Token" }));
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("sk-secret-123");
    await expect.element(input).toHaveAttribute("type", "password");

    await userEvent.click(page.getByRole("button", { name: "Show Deploy Token" }));
    await expect.element(input).toHaveAttribute("type", "text");
    await expect.element(input).toHaveValue("sk-secret-123");

    await userEvent.click(page.getByRole("button", { name: "Hide Deploy Token" }));
    await expect.element(input).toHaveAttribute("type", "password");
    writeText.mockRestore();
  });

  it("collapses to an expired row when expired or server reports expired", async () => {
    const unusedRead = vi.fn<SecretDeliveryReadAction>();
    {
      await using _expiredScreen = await render(
        <SecretDeliveryCardView
          item={makeItem({ expiresAt: IsoDateTime.make("2020-01-01T00:00:00.000Z") })}
          visibility="local"
          canRead
          readSecret={unusedRead}
        />,
      );
      await expect.element(page.getByText("Deploy Token · Expired")).toBeVisible();
    }

    const expiredRead = vi.fn<SecretDeliveryReadAction>(async () => ({
      _tag: "Failure",
      cause: Cause.fail(new SecretDeliveryError({ reason: "expired" })),
    }));
    await using _liveScreen = await render(
      <SecretDeliveryCardView
        item={makeItem()}
        visibility="local"
        canRead
        readSecret={expiredRead}
      />,
    );
    await userEvent.click(page.getByRole("button", { name: "Show Deploy Token" }));
    await expect.element(page.getByText("Deploy Token · Expired")).toBeVisible();
  });

  it("hides values when scope is missing or visibility is inherited", async () => {
    const unusedRead = vi.fn<SecretDeliveryReadAction>();
    {
      await using _unprivileged = await render(
        <SecretDeliveryCardView
          item={makeItem()}
          visibility="local"
          canRead={false}
          readSecret={unusedRead}
        />,
      );
      await expect.element(page.getByText("Deploy Token · Private secret")).toBeVisible();
    }

    await using _inherited = await render(
      <SecretDeliveryCardView
        item={makeItem()}
        visibility="inherited"
        canRead
        readSecret={unusedRead}
      />,
    );
    await expect
      .element(page.getByText("Deploy Token · Available in the original thread"))
      .toBeVisible();
  });
});
