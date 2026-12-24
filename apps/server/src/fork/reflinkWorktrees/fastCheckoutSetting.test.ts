import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  type CheckoutCacheRetention,
  checkoutCacheRetention,
  fastCheckoutCapabilities,
  fastCheckoutFor,
  sameCheckoutCacheRetention,
  syncCheckoutCacheSettings,
} from "./fastCheckoutSetting.ts";

const settings = {
  fastWorktreeCheckout: false,
  reflinkWorktrees: true,
  worktreesDirectory: "/w",
};

describe("fast checkout setting", () => {
  it.each([
    ["darwin", false, { fastWorktreeCheckout: true }],
    ["linux", true, { reflinkWorktrees: true }],
    ["win32", false, {}],
    ["freebsd", false, {}],
  ] as const)("%s honors its own setting", (platform, enabled, capabilities) => {
    expect(fastCheckoutFor(settings, platform)).toBe(enabled);
    expect(fastCheckoutCapabilities(platform)).toEqual(capabilities);
    expect(checkoutCacheRetention(settings, platform)).toEqual({
      enabled,
      current: "/w",
    });
  });

  it.each([
    [{ enabled: true, current: "/w" }, true],
    [{ enabled: false, current: "/w" }, false],
    [{ enabled: true, current: "/v" }, false],
  ])("compares retention %o: %s", (other, same) => {
    expect(sameCheckoutCacheRetention({ enabled: true, current: "/w" }, other)).toBe(same);
  });

  it.effect("applies checkout cache settings at boot and again only when they change", () =>
    Effect.gen(function* () {
      const settingsChanges = yield* PubSub.unbounded<ServerSettings>();
      const applied = yield* Queue.unbounded<CheckoutCacheRetention>();
      yield* syncCheckoutCacheSettings(
        {
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
            Effect.map(Stream.fromSubscription),
          ),
        },
        "linux",
        (retention) => Queue.offer(applied, retention).pipe(Effect.asVoid),
      );
      expect((yield* Queue.take(applied)).current).toBe("");

      yield* PubSub.publish(settingsChanges, {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: !DEFAULT_SERVER_SETTINGS.defaultAutoPull,
      });
      yield* PubSub.publish(settingsChanges, {
        ...DEFAULT_SERVER_SETTINGS,
        previousWorktreesDirectories: ["/srv/old-worktrees"],
      });
      yield* PubSub.publish(settingsChanges, {
        ...DEFAULT_SERVER_SETTINGS,
        worktreesDirectory: "/srv/worktrees",
      });
      expect((yield* Queue.take(applied)).current).toBe("/srv/worktrees");
      expect(yield* Queue.size(applied)).toBe(0);
    }).pipe(Effect.scoped),
  );
});
