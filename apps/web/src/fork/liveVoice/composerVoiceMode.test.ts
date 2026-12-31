import {
  resolveComposerVoiceMode,
  resolveLiveVoiceFastSupport,
} from "@t3tools/client-runtime/fork/composer-voice-mode";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveLiveVoiceDisabledReason,
  resolveLiveVoiceFastDisabledReason,
} from "./composerVoiceMode";

describe("resolveComposerVoiceMode", () => {
  it("keeps the preferred mode when all modes are available and idle", () => {
    for (const preferredMode of [
      "dictation",
      "live-voice",
      "live-voice-fast",
      "voice-call",
    ] as const) {
      expect(
        resolveComposerVoiceMode({
          preferredMode,
          dictationShown: true,
          dictationCanStart: true,
          dictationActive: false,
          liveVoiceAllowed: true,
          liveVoiceAvailable: true,
          liveVoiceFastAvailable: true,
          activeLiveMode: null,
        }),
      ).toEqual({
        effectiveMode: preferredMode,
        showSwitcher: true,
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
        liveVoiceAvailable: true,
        activeLiveMode: null,
      }),
    ).toEqual({
      effectiveMode: "dictation",
      showSwitcher: true,
    });
  });

  it("follows the selected mode while a live session is active so users can switch modes directly", () => {
    expect(
      resolveComposerVoiceMode({
        preferredMode: "voice-call",
        dictationShown: true,
        dictationCanStart: true,
        dictationActive: false,
        liveVoiceAllowed: true,
        liveVoiceAvailable: true,
        activeLiveMode: "live-voice",
      }),
    ).toEqual({
      effectiveMode: "voice-call",
      showSwitcher: true,
    });

    expect(
      resolveComposerVoiceMode({
        preferredMode: "dictation",
        dictationShown: true,
        dictationCanStart: true,
        dictationActive: false,
        liveVoiceAllowed: true,
        liveVoiceAvailable: true,
        activeLiveMode: "live-voice",
      }),
    ).toEqual({
      effectiveMode: "dictation",
      showSwitcher: true,
    });

    expect(
      resolveComposerVoiceMode({
        preferredMode: "live-voice",
        dictationShown: true,
        dictationCanStart: true,
        dictationActive: false,
        liveVoiceAllowed: true,
        liveVoiceAvailable: false,
        activeLiveMode: "live-voice",
      }),
    ).toEqual({
      effectiveMode: "live-voice",
      showSwitcher: true,
    });
  });

  it("falls back to dictation when live voice is unavailable and dictation can start", () => {
    expect(
      resolveComposerVoiceMode({
        preferredMode: "live-voice",
        dictationShown: true,
        dictationCanStart: true,
        dictationActive: false,
        liveVoiceAllowed: true,
        liveVoiceAvailable: false,
        activeLiveMode: null,
      }),
    ).toEqual({
      effectiveMode: "dictation",
      showSwitcher: true,
    });
  });

  it("keeps the preferred live mode without flicker when live voice is unavailable and dictation is disabled", () => {
    expect(
      resolveComposerVoiceMode({
        preferredMode: "voice-call",
        dictationShown: true,
        dictationCanStart: false,
        dictationActive: false,
        liveVoiceAllowed: true,
        liveVoiceAvailable: false,
        activeLiveMode: null,
      }),
    ).toEqual({
      effectiveMode: "voice-call",
      showSwitcher: true,
    });
  });

  it("hides the switcher and offers dictation during approval or pending questions even during an active call", () => {
    expect(
      resolveComposerVoiceMode({
        preferredMode: "live-voice",
        dictationShown: true,
        dictationCanStart: true,
        dictationActive: false,
        liveVoiceAllowed: false,
        liveVoiceAvailable: false,
        activeLiveMode: "live-voice",
      }),
    ).toEqual({
      effectiveMode: "dictation",
      showSwitcher: false,
    });

    expect(
      resolveComposerVoiceMode({
        preferredMode: "live-voice",
        dictationShown: false,
        dictationCanStart: false,
        dictationActive: false,
        liveVoiceAllowed: false,
        liveVoiceAvailable: false,
        activeLiveMode: "voice-call",
      }),
    ).toEqual({
      effectiveMode: "voice-call",
      showSwitcher: false,
    });
  });

  it("falls back to active live mode or live-voice when dictation is hidden and returns null when nothing is available", () => {
    expect(
      resolveComposerVoiceMode({
        preferredMode: "dictation",
        dictationShown: false,
        dictationCanStart: false,
        dictationActive: false,
        liveVoiceAllowed: true,
        liveVoiceAvailable: true,
        activeLiveMode: null,
      }),
    ).toEqual({
      effectiveMode: "live-voice",
      showSwitcher: true,
    });

    expect(
      resolveComposerVoiceMode({
        preferredMode: "dictation",
        dictationShown: false,
        dictationCanStart: false,
        dictationActive: false,
        liveVoiceAllowed: true,
        liveVoiceAvailable: true,
        activeLiveMode: "voice-call",
      }),
    ).toEqual({
      effectiveMode: "voice-call",
      showSwitcher: true,
    });

    expect(
      resolveComposerVoiceMode({
        preferredMode: "dictation",
        dictationShown: false,
        dictationCanStart: false,
        dictationActive: false,
        liveVoiceAllowed: false,
        liveVoiceAvailable: false,
        activeLiveMode: null,
      }),
    ).toEqual({
      effectiveMode: null,
      showSwitcher: false,
    });
  });

  it("falls back from live-voice-fast to live-voice when fast mode is unavailable but live voice works", () => {
    expect(
      resolveComposerVoiceMode({
        preferredMode: "live-voice-fast",
        dictationShown: true,
        dictationCanStart: true,
        dictationActive: false,
        liveVoiceAllowed: true,
        liveVoiceAvailable: true,
        liveVoiceFastAvailable: false,
        activeLiveMode: null,
      }),
    ).toEqual({
      effectiveMode: "live-voice",
      showSwitcher: true,
    });

    expect(
      resolveComposerVoiceMode({
        preferredMode: "live-voice-fast",
        dictationShown: true,
        dictationCanStart: false,
        dictationActive: false,
        liveVoiceAllowed: true,
        liveVoiceAvailable: false,
        liveVoiceFastAvailable: false,
        activeLiveMode: null,
      }),
    ).toEqual({
      effectiveMode: "live-voice-fast",
      showSwitcher: true,
    });

    expect(
      resolveComposerVoiceMode({
        preferredMode: "live-voice-fast",
        dictationShown: true,
        dictationCanStart: true,
        dictationActive: false,
        liveVoiceAllowed: true,
        liveVoiceAvailable: false,
        liveVoiceFastAvailable: false,
        activeLiveMode: "live-voice-fast",
      }),
    ).toEqual({
      effectiveMode: "live-voice-fast",
      showSwitcher: true,
    });
  });
});

describe("resolveLiveVoiceFastDisabledReason", () => {
  it("explains side chats, subagent threads, older servers, and missing fast models", () => {
    expect(resolveLiveVoiceFastDisabledReason("supported")).toBeNull();
    expect(resolveLiveVoiceFastDisabledReason("side-chat")).toBe("Unavailable in side chats");
    expect(resolveLiveVoiceFastDisabledReason("subagent")).toBe("Unavailable in subagent threads");
    expect(resolveLiveVoiceFastDisabledReason("unsupported-server")).toBe(
      "Update this server to use live voice fast",
    );
    expect(resolveLiveVoiceFastDisabledReason("no-fast-model")).toBe(
      "No fast agent model available",
    );
    expect(resolveLiveVoiceFastDisabledReason("unavailable")).toBe("Unavailable right now");
    expect(
      resolveLiveVoiceFastSupport({
        isSideChat: true,
        providers: null,
        settings: null,
      }),
    ).toBe("side-chat");
    expect(
      resolveLiveVoiceFastSupport({
        isSubagent: true,
        providers: null,
        settings: null,
      }),
    ).toBe("subagent");
    expect(
      resolveLiveVoiceFastSupport({
        serverSupported: false,
        providers: null,
        settings: null,
      }),
    ).toBe("unsupported-server");
  });
});

describe("resolveLiveVoiceDisabledReason", () => {
  const threadId = ThreadId.make("thread-1");

  it("prioritizes the new thread block, then audio support, then the send block, then generic unavailability", () => {
    expect(
      resolveLiveVoiceDisabledReason({
        createBlockReason: "Send a first message",
        acceptsAudio: false,
        sendDisabledReason: null,
        disabled: true,
        threadId: null,
      }),
    ).toBe("Send a first message");

    expect(
      resolveLiveVoiceDisabledReason({
        createBlockReason: null,
        acceptsAudio: false,
        sendDisabledReason: null,
        disabled: false,
        threadId,
      }),
    ).toBe("Choose one available model that supports audio");

    expect(
      resolveLiveVoiceDisabledReason({
        createBlockReason: null,
        acceptsAudio: true,
        sendDisabledReason: "Workspace folder missing",
        disabled: true,
        threadId,
      }),
    ).toBe("Workspace folder missing");

    expect(
      resolveLiveVoiceDisabledReason({
        createBlockReason: null,
        acceptsAudio: true,
        sendDisabledReason: null,
        disabled: true,
        threadId,
      }),
    ).toBe("Unavailable right now");

    expect(
      resolveLiveVoiceDisabledReason({
        createBlockReason: null,
        acceptsAudio: true,
        sendDisabledReason: null,
        disabled: false,
        threadId,
      }),
    ).toBeNull();
  });
});
