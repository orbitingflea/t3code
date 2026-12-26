import { describe, expect, it } from "vite-plus/test";

import { LiveVoiceStateMachine, type LiveVoiceSegmenterAction } from "./liveVoiceStateMachine.ts";

const FRAME_SAMPLES = 512; // 32 ms at 16 kHz

function makeFrame(fill: number, length = FRAME_SAMPLES): Float32Array {
  const buf = new Float32Array(length);
  buf.fill(fill);
  return buf;
}

function pushMany(
  fsm: LiveVoiceStateMachine,
  count: number,
  probability: number,
  fill = 0.25,
): LiveVoiceSegmenterAction[] {
  const actions: LiveVoiceSegmenterAction[] = [];
  for (let i = 0; i < count; i += 1) {
    actions.push(...fsm.pushFrame(makeFrame(fill), probability));
  }
  return actions;
}

describe("LiveVoiceStateMachine", () => {
  it("discards brief noise under 0.5 s without triggering turn-endpoint detection", () => {
    const fsm = new LiveVoiceStateMachine();

    // 10 frames = 320 ms voiced noise (< 500 ms) does not expose buffered speech.
    expect(pushMany(fsm, 10, 0.9, 0.5)).toEqual([]);
    expect(fsm.getSnapshot().phase).toBe("speaking");
    expect(fsm.getSnapshot().hasBufferedSpeech).toBe(false);

    // 19 frames (608 ms) silence discards brief noise under 0.5 s.
    const actions = pushMany(fsm, 19, 0.05, 0.09);
    expect(actions).toEqual([]);
    expect(fsm.getSnapshot().phase).toBe("listening");
    expect(fsm.getSnapshot().hasBufferedSpeech).toBe(false);

    // Next immediate speech keeps the 320 ms trailing silence pre-roll rather than starting dry.
    expect(pushMany(fsm, 20, 0.9, 0.4)).toEqual([]);
    const hangUp = fsm.hangUp();
    expect(hangUp).toHaveLength(1);
    if (hangUp[0]!.type === "send") {
      expect(hangUp[0]!.pcm?.[0]).toBeCloseTo(0.09, 5);
    }

    // Explicit cancelToDraft before 500 ms clears the active utterance so audio never leaks forward.
    expect(pushMany(fsm, 8, 0.9, 0.8)).toEqual([]);
    expect(fsm.cancelToDraft()).toEqual([]);
    expect(fsm.getSnapshot().phase).toBe("listening");
    expect(pushMany(fsm, 20, 0.9, 0.25)).toEqual([]);
    const nextSend = fsm.hangUp();
    expect(nextSend).toHaveLength(1);
    if (nextSend[0]!.type === "send") {
      expect(nextSend[0]!.pcm?.length).toBe(20 * FRAME_SAMPLES);
      expect(nextSend[0]!.pcm?.[0]).toBeCloseTo(0.25, 5);
    }
  });

  it("includes pre-roll, checks trailing <= 8 s on pause, and sends full utterance on turn_complete", () => {
    const fsm = new LiveVoiceStateMachine();

    // 15 frames (480 ms) pre-roll silence marked with 0.11; only trailing 320 ms (5120 samples) kept.
    expect(pushMany(fsm, 15, 0.05, 0.11)).toEqual([]);

    // 320 frames (~10.24 s) voiced speech marked with 0.77.
    expect(pushMany(fsm, 320, 0.9, 0.77)).toEqual([]);

    // 19 frames (608 ms) silence triggers Smart Turn check with trailing 8 s (128,000 samples).
    const pauseActions = pushMany(fsm, 19, 0.05, 0);
    expect(pauseActions).toHaveLength(1);
    const check = pauseActions[0]!;
    expect(check.type).toBe("check_turn_endpoint");
    if (check.type !== "check_turn_endpoint") {
      return;
    }
    expect(check.trailingPcm.length).toBe(128_000);
    expect(fsm.getSnapshot().phase).toBe("checking_pause");

    // Resolve complete: sends full utterance (320 ms pre-roll + 10.24 s speech + 320 ms trimmed silence).
    const sendActions = fsm.resolvePauseCheck(check.checkId, { kind: "result", complete: true });
    expect(sendActions).toHaveLength(1);
    const sent = sendActions[0]!;
    expect(sent.type).toBe("send");
    if (sent.type !== "send") {
      return;
    }
    expect(sent.reason).toBe("turn_complete");
    expect(sent.pcm?.length).toBe(5120 + 320 * FRAME_SAMPLES + 5120);
    expect(sent.pcm?.[0]).toBeCloseTo(0.11, 5);
    expect(sent.pcm?.[5120]).toBeCloseTo(0.77, 5);
    expect(fsm.getSnapshot().phase).toBe("listening");
  });

  it("ignores stale pause-check completions when speech resumes and falls back after 10 s silence", () => {
    const fsm = new LiveVoiceStateMachine();

    // Speak 640 ms, pause 608 ms -> check #1.
    pushMany(fsm, 20, 0.9, 0.5);
    const firstCheck = pushMany(fsm, 19, 0.05, 0);
    expect(firstCheck).toHaveLength(1);
    const check1Id = firstCheck[0]!.type === "check_turn_endpoint" ? firstCheck[0]!.checkId : -1;

    // Speech resumes while check #1 is in flight -> cancels pending check.
    expect(pushMany(fsm, 5, 0.85, 0.6)).toEqual([]);
    expect(fsm.getSnapshot().phase).toBe("speaking");
    expect(fsm.resolvePauseCheck(check1Id, { kind: "result", complete: true })).toEqual([]);

    // Pause 608 ms -> check #2 returns incomplete, so keep recording without re-polling Smart Turn.
    const secondCheck = pushMany(fsm, 19, 0.05, 0);
    expect(secondCheck).toHaveLength(1);
    const check2Id = secondCheck[0]!.type === "check_turn_endpoint" ? secondCheck[0]!.checkId : -1;
    expect(fsm.resolvePauseCheck(check2Id, { kind: "result", complete: false })).toEqual([]);
    expect(fsm.getSnapshot().phase).toBe("speaking");

    // Continuing silence up to 10 s (313 total silence frames; 19 already pushed) triggers fallback once.
    const almost = pushMany(fsm, 293, 0.05, 0);
    expect(almost).toEqual([]);
    const fallback = pushMany(fsm, 1, 0.05, 0);
    expect(fallback).toHaveLength(1);
    expect(fallback[0]!.type).toBe("send");
    if (fallback[0]!.type === "send") {
      expect(fallback[0]!.reason).toBe("silence_fallback");
      // Trailing 10 s silence is trimmed down to 320 ms (5120 samples).
      expect(fallback[0]!.pcm?.length).toBe((20 + 19 + 5) * FRAME_SAMPLES + 5120);
    }
    expect(fsm.getSnapshot().phase).toBe("listening");
  });

  it("flushes buffered speech on mute and hangUp, and converts mid-utterance speech to draft on cancelToDraft", () => {
    const fsm = new LiveVoiceStateMachine();

    // Mute sends >= 500 ms buffered speech and ignores subsequent frames until unmuted.
    pushMany(fsm, 20, 0.9, 0.4);
    const muteActions = fsm.setMuted(true);
    expect(muteActions).toHaveLength(1);
    expect(muteActions[0]!.type).toBe("send");
    if (muteActions[0]!.type === "send") {
      expect(muteActions[0]!.reason).toBe("mute");
    }
    expect(fsm.getSnapshot().phase).toBe("muted");
    expect(pushMany(fsm, 30, 0.95, 0.9)).toEqual([]);

    // Unmute, speak, then Esc -> draft.
    expect(fsm.setMuted(false)).toEqual([]);
    pushMany(fsm, 20, 0.9, 0.3);
    const draftActions = fsm.cancelToDraft();
    expect(draftActions).toHaveLength(1);
    expect(draftActions[0]!.type).toBe("draft");
    expect(fsm.getSnapshot().phase).toBe("listening");
    expect(fsm.cancelToDraft()).toEqual([]);

    // Hang up sends >= 500 ms buffered speech.
    pushMany(fsm, 20, 0.9, 0.2);
    const hangUpActions = fsm.hangUp();
    expect(hangUpActions).toHaveLength(1);
    expect(hangUpActions[0]!.type).toBe("send");
    if (hangUpActions[0]!.type === "send") {
      expect(hangUpActions[0]!.reason).toBe("hangup");
    }
  });

  it("enforces the 5-minute single-utterance cap without cutting normal continuous speech early", () => {
    const fsm = new LiveVoiceStateMachine({ maxUtteranceMs: 1_000, minSpeechMs: 200 });

    // 31 frames = 992 ms (< 1000 ms), still speaking.
    expect(pushMany(fsm, 31, 0.9, 0.5)).toEqual([]);
    expect(fsm.getSnapshot().phase).toBe("speaking");

    // 32nd frame crosses 1000 ms -> force-send clamped to exact maxUtteranceMs (16,000 samples),
    // carrying the 384 overflow samples and active speech hysteresis into the next utterance.
    const actions = pushMany(fsm, 1, 0.9, 0.5);
    expect(actions).toHaveLength(1);
    expect(actions[0]!.type).toBe("send");
    if (actions[0]!.type === "send") {
      expect(actions[0]!.reason).toBe("max_duration");
      expect(actions[0]!.pcm?.length).toBe(16_000);
      expect(actions[0]!.durationMs).toBe(1_000);
    }
    expect(fsm.getSnapshot().phase).toBe("speaking");
    // Continued speech in the 0.35..0.5 hysteresis band stays voiced without dropping samples.
    expect(pushMany(fsm, 6, 0.4, 0.6)).toEqual([]);
    const tail = fsm.hangUp();
    expect(tail).toHaveLength(1);
    if (tail[0]!.type === "send") {
      expect(tail[0]!.pcm?.length).toBe(384 + 6 * FRAME_SAMPLES);
    }
  });

  it("emits preliminary chunks on post-pause speech resumption after 12 s and every 15 s, then guarantees a final chunk", () => {
    const fsm = new LiveVoiceStateMachine({ utteranceIdPrefix: "sess" });

    expect(pushMany(fsm, 375, 0.9, 0.31)).toEqual([]);
    expect(pushMany(fsm, 8, 0.05, 0.02)).toEqual([]);
    expect(fsm.getSnapshot().hasDispatchedEarlyChunk).toBe(false);

    const firstEarly = pushMany(fsm, 1, 0.9, 0.62);
    expect(firstEarly).toHaveLength(1);
    expect(firstEarly[0]!.type).toBe("send");
    if (firstEarly[0]!.type === "send") {
      expect(firstEarly[0]!.reason).toBe("early_chunk");
      expect(firstEarly[0]!.chunkRole).toBe("preliminary");
      expect(firstEarly[0]!.utteranceId).toBe("sess-1");
      expect(firstEarly[0]!.pcm?.length).toBe((375 + 8) * FRAME_SAMPLES);
      expect(firstEarly[0]!.pcm?.[0]).toBeCloseTo(0.31, 5);
    }
    expect(fsm.getSnapshot().phase).toBe("speaking");
    expect(fsm.getSnapshot().hasDispatchedEarlyChunk).toBe(true);

    expect(pushMany(fsm, 300, 0.9, 0.62)).toEqual([]);
    expect(pushMany(fsm, 8, 0.05, 0.03)).toEqual([]);
    expect(pushMany(fsm, 1, 0.9, 0.65)).toEqual([]);

    expect(pushMany(fsm, 160, 0.9, 0.65)).toEqual([]);
    expect(pushMany(fsm, 8, 0.05, 0.04)).toEqual([]);
    const secondEarly = pushMany(fsm, 1, 0.9, 0.88);
    expect(secondEarly).toHaveLength(1);
    expect(secondEarly[0]!.type).toBe("send");
    if (secondEarly[0]!.type === "send") {
      expect(secondEarly[0]!.reason).toBe("early_chunk");
      expect(secondEarly[0]!.chunkRole).toBe("preliminary");
      expect(secondEarly[0]!.utteranceId).toBe("sess-1");
      expect(secondEarly[0]!.pcm?.[0]).toBeCloseTo(0.02, 5);
      expect(secondEarly[0]!.pcm?.[8 * FRAME_SAMPLES]).toBeCloseTo(0.62, 5);
    }

    expect(pushMany(fsm, 1, 0.9, 0.88)).toEqual([]);
    const pauseCheck = pushMany(fsm, 19, 0.05, 0);
    expect(pauseCheck).toHaveLength(1);
    expect(pauseCheck[0]!.type).toBe("check_turn_endpoint");
    if (pauseCheck[0]!.type !== "check_turn_endpoint") {
      return;
    }
    expect(pauseCheck[0]!.trailingPcm.length).toBe(128_000);

    const finalActions = fsm.resolvePauseCheck(pauseCheck[0]!.checkId, {
      kind: "result",
      complete: true,
    });
    expect(finalActions).toHaveLength(1);
    expect(finalActions[0]!.type).toBe("send");
    if (finalActions[0]!.type === "send") {
      expect(finalActions[0]!.reason).toBe("turn_complete");
      expect(finalActions[0]!.chunkRole).toBe("final");
      expect(finalActions[0]!.utteranceId).toBe("sess-1");
      expect(finalActions[0]!.pcm).toBeNull();
      expect(finalActions[0]!.durationMs).toBe(0);
    }
    expect(fsm.getSnapshot().phase).toBe("listening");
    expect(fsm.getSnapshot().hasDispatchedEarlyChunk).toBe(false);

    expect(pushMany(fsm, 375, 0.9, 0.21)).toEqual([]);
    expect(pushMany(fsm, 8, 0.05, 0.04)).toEqual([]);
    const nextUtteranceEarly = pushMany(fsm, 1, 0.9, 0.77);
    expect(nextUtteranceEarly).toHaveLength(1);
    if (nextUtteranceEarly[0]!.type === "send") {
      expect(nextUtteranceEarly[0]!.utteranceId).toBe("sess-2");
    }
    expect(pushMany(fsm, 11, 0.9, 0.77)).toEqual([]);
    expect(fsm.getSnapshot().hasBufferedSpeech).toBe(true);
    const nextPause = pushMany(fsm, 19, 0.05, 0);
    expect(nextPause).toHaveLength(1);
    if (nextPause[0]!.type !== "check_turn_endpoint") {
      return;
    }
    const spokenFinal = fsm.resolvePauseCheck(nextPause[0]!.checkId, {
      kind: "result",
      complete: true,
    });
    expect(spokenFinal).toHaveLength(1);
    if (spokenFinal[0]!.type === "send") {
      expect(spokenFinal[0]!.chunkRole).toBe("final");
      expect(spokenFinal[0]!.utteranceId).toBe("sess-2");
      expect(spokenFinal[0]!.pcm?.length).toBe((8 + 12) * FRAME_SAMPLES + 5120);
      expect(spokenFinal[0]!.pcm?.[0]).toBeCloseTo(0.04, 5);
      expect(spokenFinal[0]!.pcm?.[8 * FRAME_SAMPLES]).toBeCloseTo(0.77, 5);
    }
  });

  it("does not split when stopping cleanly after 12 s, and flushes brief post-split tails on mute, hangUp, and cancelToDraft", () => {
    const fsm = new LiveVoiceStateMachine({ utteranceIdPrefix: "sess" });

    expect(pushMany(fsm, 410, 0.9, 0.4)).toEqual([]);
    const singleCheck = pushMany(fsm, 19, 0.05, 0);
    expect(singleCheck).toHaveLength(1);
    if (singleCheck[0]!.type !== "check_turn_endpoint") {
      return;
    }
    const singleSend = fsm.resolvePauseCheck(singleCheck[0]!.checkId, {
      kind: "result",
      complete: true,
    });
    expect(singleSend).toHaveLength(1);
    if (singleSend[0]!.type === "send") {
      expect(singleSend[0]!.reason).toBe("turn_complete");
      expect(singleSend[0]!.chunkRole).toBeUndefined();
      expect(singleSend[0]!.utteranceId).toBeUndefined();
    }

    expect(pushMany(fsm, 380, 0.9, 0.5)).toEqual([]);
    const pendingCheck = pushMany(fsm, 19, 0.05, 0.01);
    expect(pendingCheck).toHaveLength(1);
    const checkId = pendingCheck[0]!.type === "check_turn_endpoint" ? pendingCheck[0]!.checkId : -1;
    const earlyOnResume = pushMany(fsm, 1, 0.9, 0.7);
    expect(earlyOnResume).toHaveLength(1);
    expect(fsm.resolvePauseCheck(checkId, { kind: "result", complete: true })).toEqual([]);
    const muteFinal = fsm.setMuted(true);
    expect(muteFinal).toHaveLength(1);
    if (muteFinal[0]!.type === "send") {
      expect(muteFinal[0]!.reason).toBe("mute");
      expect(muteFinal[0]!.chunkRole).toBe("final");
      expect(muteFinal[0]!.utteranceId).toBe("sess-1");
      expect(muteFinal[0]!.pcm).toBeNull();
    }

    expect(fsm.setMuted(false)).toEqual([]);
    expect(pushMany(fsm, 380, 0.9, 0.2)).toEqual([]);
    expect(pushMany(fsm, 8, 0.05, 0.01)).toEqual([]);
    const earlyBeforeEsc = pushMany(fsm, 1, 0.9, 0.9);
    expect(earlyBeforeEsc).toHaveLength(1);
    if (earlyBeforeEsc[0]!.type === "send") {
      expect(earlyBeforeEsc[0]!.utteranceId).toBe("sess-2");
    }
    expect(pushMany(fsm, 11, 0.9, 0.9)).toEqual([]);
    const drafted = fsm.cancelToDraft();
    expect(drafted).toHaveLength(1);
    expect(drafted[0]!.type).toBe("draft");
    expect(fsm.getSnapshot().phase).toBe("listening");
    expect(fsm.getSnapshot().hasDispatchedEarlyChunk).toBe(false);

    expect(pushMany(fsm, 380, 0.9, 0.25)).toEqual([]);
    expect(pushMany(fsm, 8, 0.05, 0.01)).toEqual([]);
    const earlyBeforeHangUp = pushMany(fsm, 1, 0.9, 0.75);
    expect(earlyBeforeHangUp).toHaveLength(1);
    if (earlyBeforeHangUp[0]!.type === "send") {
      expect(earlyBeforeHangUp[0]!.utteranceId).toBe("sess-3");
    }
    const hangUpFinal = fsm.hangUp();
    expect(hangUpFinal).toHaveLength(1);
    if (hangUpFinal[0]!.type === "send") {
      expect(hangUpFinal[0]!.reason).toBe("hangup");
      expect(hangUpFinal[0]!.chunkRole).toBe("final");
      expect(hangUpFinal[0]!.utteranceId).toBe("sess-3");
      expect(hangUpFinal[0]!.pcm).toBeNull();
    }
  });

  it("preserves queued frames across rapid unmute and re-mute while pending mute flushes", () => {
    const fsm = new LiveVoiceStateMachine();

    expect(pushMany(fsm, 10, 0.9, 0.4)).toEqual([]);
    fsm.beginMute();
    expect(fsm.isPendingMute()).toBe(true);
    expect(fsm.getSnapshot()).toMatchObject({ muted: true, phase: "speaking" });

    expect(fsm.setMuted(false)).toEqual([]);
    expect(fsm.isPendingMute()).toBe(true);
    expect(fsm.getSnapshot()).toMatchObject({ muted: false, phase: "speaking" });

    expect(pushMany(fsm, 12, 0.9, 0.5)).toEqual([]);
    const flushed = fsm.finishMute();
    expect(flushed).toHaveLength(1);
    expect(flushed[0]!.type).toBe("send");
    if (flushed[0]!.type === "send") {
      expect(flushed[0]!.pcm?.length).toBe(22 * FRAME_SAMPLES);
    }
    expect(fsm.isPendingMute()).toBe(false);
    expect(fsm.getSnapshot().phase).toBe("listening");

    expect(pushMany(fsm, 20, 0.9, 0.3)).toEqual([]);
    fsm.beginMute();
    expect(fsm.setMuted(false)).toEqual([]);
    fsm.beginMute();
    expect(fsm.getSnapshot().muted).toBe(true);

    const reMuted = fsm.finishMute();
    expect(reMuted).toHaveLength(1);
    expect(fsm.isPendingMute()).toBe(false);
    expect(fsm.getSnapshot().phase).toBe("muted");
  });

  it("enforces maxUtteranceMs across repeated early splits and emits a final chunk (#1389)", () => {
    const fsm = new LiveVoiceStateMachine({
      utteranceIdPrefix: "sess",
      maxUtteranceMs: 30_000,
      earlyChunkFirstMinUtteranceMs: 12_000,
      earlyChunkNextMinUtteranceMs: 12_000,
      earlyChunkMinSpeechMs: 5_000,
      earlyChunkMinPauseMs: 250,
    });

    expect(pushMany(fsm, 375, 0.9, 0.3)).toEqual([]);
    expect(pushMany(fsm, 8, 0.05, 0.01)).toEqual([]);
    const first = pushMany(fsm, 1, 0.9, 0.5);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      type: "send",
      reason: "early_chunk",
      chunkRole: "preliminary",
      utteranceId: "sess-1",
    });

    expect(pushMany(fsm, 375, 0.9, 0.5)).toEqual([]);
    expect(pushMany(fsm, 8, 0.05, 0.02)).toEqual([]);
    const second = pushMany(fsm, 1, 0.9, 0.7);
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({
      type: "send",
      reason: "early_chunk",
      chunkRole: "preliminary",
      utteranceId: "sess-1",
    });

    const tail = pushMany(fsm, 175, 0.9, 0.7);
    expect(tail).toHaveLength(1);
    expect(tail[0]).toMatchObject({
      type: "send",
      reason: "max_duration",
      chunkRole: "final",
      utteranceId: "sess-1",
    });
    expect(fsm.getSnapshot().hasDispatchedEarlyChunk).toBe(false);
  });
});
