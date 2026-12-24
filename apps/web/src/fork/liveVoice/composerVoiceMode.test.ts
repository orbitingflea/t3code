import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { resolveComposerVoiceMode, resolveLiveVoiceDisabledReason } from "./composerVoiceMode";

describe("resolveComposerVoiceMode", () => {
  it("keeps the preferred mode when all modes are available and idle", () => {
    for (const preferredMode of ["dictation", "live-voice", "voice-call"] as const) {
      expect(
        resolveComposerVoiceMode({
          preferredMode,
          dictationShown: true,
          dictationCanStart: true,
          dictationActive: false,
          liveVoiceAllowed: true,
          liveVoiceCanStart: true,
          activeLiveMode: null,
        }),
      ).toEqual({
        effectiveMode: preferredMode,
        showSwitcher: true,
        isTemporaryFallback: false,
      });
    }
  });

  it("overrides to dictation while dictation is active even if another mode is preferred", () => {
    expect(
      resolveComposerVoiceMode({
        preferredMode: "live-voice",
        dictationShown: true,
        dictationCanStart: false,
        dictationActive: true,
        liveVoiceAllowed: true,
        liveVoiceCanStart: true,
        activeLiveMode: null,
      }),
    ).toEqual({
      effectiveMode: "dictation",
      showSwitcher: true,
      isTemporaryFallback: true,
    });
  });

  it("pins to the active live voice or voice call mode while a session is active on this thread", () => {
    expect(
      resolveComposerVoiceMode({
        preferredMode: "dictation",
        dictationShown: true,
        dictationCanStart: true,
        dictationActive: false,
        liveVoiceAllowed: false,
        liveVoiceCanStart: false,
        activeLiveMode: "voice-call",
      }),
    ).toEqual({
      effectiveMode: "voice-call",
      showSwitcher: false,
      isTemporaryFallback: true,
    });
  });

  it("falls back to dictation when live voice cannot start and dictation can start", () => {
    expect(
      resolveComposerVoiceMode({
        preferredMode: "live-voice",
        dictationShown: true,
        dictationCanStart: true,
        dictationActive: false,
        liveVoiceAllowed: true,
        liveVoiceCanStart: false,
        activeLiveMode: null,
      }),
    ).toEqual({
      effectiveMode: "dictation",
      showSwitcher: true,
      isTemporaryFallback: true,
    });
  });

  it("keeps the preferred live mode without flicker when both dictation and live voice are disabled", () => {
    expect(
      resolveComposerVoiceMode({
        preferredMode: "voice-call",
        dictationShown: true,
        dictationCanStart: false,
        dictationActive: false,
        liveVoiceAllowed: true,
        liveVoiceCanStart: false,
        activeLiveMode: null,
      }),
    ).toEqual({
      effectiveMode: "voice-call",
      showSwitcher: true,
      isTemporaryFallback: false,
    });
  });

  it("hides the switcher and falls back to dictation during approval or pending questions", () => {
    expect(
      resolveComposerVoiceMode({
        preferredMode: "live-voice",
        dictationShown: true,
        dictationCanStart: true,
        dictationActive: false,
        liveVoiceAllowed: false,
        liveVoiceCanStart: false,
        activeLiveMode: null,
      }),
    ).toEqual({
      effectiveMode: "dictation",
      showSwitcher: false,
      isTemporaryFallback: true,
    });
  });

  it("falls back to live-voice when dictation is hidden and returns null when nothing is available", () => {
    expect(
      resolveComposerVoiceMode({
        preferredMode: "dictation",
        dictationShown: false,
        dictationCanStart: false,
        dictationActive: false,
        liveVoiceAllowed: true,
        liveVoiceCanStart: true,
        activeLiveMode: null,
      }),
    ).toEqual({
      effectiveMode: "live-voice",
      showSwitcher: true,
      isTemporaryFallback: true,
    });

    expect(
      resolveComposerVoiceMode({
        preferredMode: "dictation",
        dictationShown: false,
        dictationCanStart: false,
        dictationActive: false,
        liveVoiceAllowed: false,
        liveVoiceCanStart: false,
        activeLiveMode: null,
      }),
    ).toEqual({
      effectiveMode: null,
      showSwitcher: false,
      isTemporaryFallback: false,
    });
  });
});

describe("resolveLiveVoiceDisabledReason", () => {
  const threadId = ThreadId.make("thread-1");

  it("prioritizes pending worktree, then audio support, then generic unavailability", () => {
    expect(
      resolveLiveVoiceDisabledReason({
        pendingNewWorktree: true,
        acceptsAudio: false,
        disabled: true,
        threadId: null,
      }),
    ).toBe("Send a first message to create the worktree first");

    expect(
      resolveLiveVoiceDisabledReason({
        pendingNewWorktree: false,
        acceptsAudio: false,
        disabled: false,
        threadId,
      }),
    ).toBe("Current model does not support audio");

    expect(
      resolveLiveVoiceDisabledReason({
        pendingNewWorktree: false,
        acceptsAudio: true,
        disabled: true,
        threadId,
      }),
    ).toBe("Unavailable right now");

    expect(
      resolveLiveVoiceDisabledReason({
        pendingNewWorktree: false,
        acceptsAudio: true,
        disabled: false,
        threadId,
      }),
    ).toBeNull();
  });
});
