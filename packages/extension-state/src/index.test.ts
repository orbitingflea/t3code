import { expect, it } from "@effect/vitest";

import {
  decideAutoPair,
  decideBridgeReady,
  type FlagOp,
  linkFailed,
  type LocalChange,
  mergeFlag,
  type OfferKind,
  offerLink,
  offerPage,
  recordFlag,
  resolveEnvironment,
} from "./index.ts";

const BOOLS = [false, true] as const;
const OFFER_KINDS: ReadonlyArray<OfferKind> = ["none", "page", "unused-link", "failed-link"];

function sequences<Item>(items: ReadonlyArray<Item>, length: number): Array<ReadonlyArray<Item>> {
  if (length === 0) return [[]];
  return sequences(items, length - 1).flatMap((rest) => items.map((item) => [...rest, item]));
}

it("preserves local flag additions and removals over stored state across all operation sequences", () => {
  for (const stored of BOOLS) {
    expect(mergeFlag(stored, "unchanged")).toBe(stored);
    for (let length = 1; length <= 4; length++) {
      for (const ops of sequences<FlagOp>(["add", "remove"], length)) {
        let local: LocalChange = "unchanged";
        for (const op of ops) {
          local = recordFlag(local, op);
        }
        expect(mergeFlag(stored, local)).toBe(ops.at(-1) === "add");
      }
    }
  }
});

it("exhaustively enforces all 512 environment storage-recovery truth-table invariants", () => {
  for (const storedPresent of BOOLS) {
    for (const storedValidUrl of BOOLS) {
      for (const storedActive of BOOLS) {
        for (const storedLocalNetwork of BOOLS) {
          for (const inMemoryPresent of BOOLS) {
            for (const inMemoryValidUrl of BOOLS) {
              for (const inMemoryLocalNetwork of BOOLS) {
                for (const sameOrigin of BOOLS) {
                  for (const removedLocally of BOOLS) {
                    const decision = resolveEnvironment({
                      storedPresent,
                      storedValidUrl,
                      storedActive,
                      storedLocalNetwork,
                      inMemoryPresent,
                      inMemoryValidUrl,
                      inMemoryLocalNetwork,
                      sameOrigin,
                      removedLocally,
                    });

                    if (!storedPresent || !storedValidUrl) {
                      expect(decision.resolution).not.toBe("keep-stored");
                      expect(decision.resolution).not.toBe("merge-same-origin");
                      if (inMemoryPresent && inMemoryValidUrl) {
                        expect(decision).toEqual({
                          resolution: "keep-in-memory",
                          localNetwork: inMemoryLocalNetwork,
                          action: "none",
                        });
                      } else {
                        expect(decision).toEqual({
                          resolution: "drop",
                          localNetwork: false,
                          action: inMemoryPresent ? "reset-and-reconnect" : "none",
                        });
                      }
                    } else if (!inMemoryPresent) {
                      if (removedLocally) {
                        expect(decision).toEqual({
                          resolution: "drop",
                          localNetwork: false,
                          action: "none",
                        });
                      } else {
                        expect(decision).toEqual({
                          resolution: "keep-stored",
                          localNetwork: storedLocalNetwork,
                          action: storedActive ? "connect" : "none",
                        });
                      }
                    } else if (inMemoryValidUrl && sameOrigin) {
                      const localNetwork = storedLocalNetwork && inMemoryLocalNetwork;
                      expect(decision).toEqual({
                        resolution: "merge-same-origin",
                        localNetwork,
                        action:
                          inMemoryLocalNetwork && !localNetwork ? "reset-and-reconnect" : "none",
                      });
                    } else {
                      expect(decision).toEqual({
                        resolution: "keep-stored",
                        localNetwork: storedLocalNetwork,
                        action: "reset-and-reconnect",
                      });
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
});

it("keeps failed links from overwriting fresh page or unused link offers across restarts", () => {
  for (const current of OFFER_KINDS) {
    const failedArrival = offerLink(current, true);
    expect(failedArrival.next).not.toBe(current === "unused-link" ? "failed-link" : "unused-link");
    if (current === "page" || current === "unused-link") {
      expect(failedArrival).toEqual({ next: current, replace: false });
    } else {
      expect(failedArrival).toEqual({ next: "failed-link", replace: true });
    }

    expect(offerLink(current, false)).toEqual({ next: "unused-link", replace: true });

    expect(offerPage(current)).toEqual(
      current === "unused-link"
        ? { next: "unused-link", replace: false }
        : { next: "page", replace: true },
    );

    expect(linkFailed(current, false)).toBe(current);
    expect(linkFailed(current, true)).toBe(current === "unused-link" ? "failed-link" : current);
  }

  let offer: OfferKind = offerLink("none", false).next;
  offer = linkFailed(offer, true);
  expect(offer).toBe("failed-link");
  offer = offerPage(offer).next;
  expect(offer).toBe("page");
  // Worker restarts and re-scans the still-open failed `/pair-browser` tab.
  const rescan = offerLink(offer, true);
  expect(rescan).toEqual({ next: "page", replace: false });
});

it("exhaustively enforces all 512 auto-pair and bridge-ready decisions", () => {
  for (const isOwnPairingLink of BOOLS) {
    for (const isLocalLoopback of BOOLS) {
      for (const isPairBrowserPath of BOOLS) {
        for (const pairedActive of BOOLS) {
          for (const dismissed of BOOLS) {
            for (const attempted of BOOLS) {
              for (const linkFailedFlag of BOOLS) {
                for (const currentOffer of OFFER_KINDS) {
                  const action = decideAutoPair({
                    isOwnPairingLink,
                    isLocalLoopback,
                    isPairBrowserPath,
                    pairedActive,
                    dismissed,
                    attempted,
                    linkFailed: linkFailedFlag,
                    currentOffer,
                  });
                  const expected =
                    isOwnPairingLink && isLocalLoopback
                      ? "pair-local-page"
                      : pairedActive
                        ? "skip"
                        : isOwnPairingLink
                          ? dismissed && linkFailedFlag
                            ? "skip"
                            : "offer-link"
                          : isPairBrowserPath || attempted || dismissed
                            ? "skip"
                            : currentOffer === "unused-link"
                              ? "skip"
                              : "probe-page";
                  expect(action).toBe(expected);
                }
              }
            }
          }
        }
      }
    }
  }

  expect(decideBridgeReady(true, false)).toBe("auto-pair-local");
  expect(decideBridgeReady(true, true)).toBe("offer-page");
  expect(decideBridgeReady(false, false)).toBe("offer-page");
  expect(decideBridgeReady(false, true)).toBe("offer-page");
});
