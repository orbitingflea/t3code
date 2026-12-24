import type { LiveVoiceMicrophoneOwner } from "@t3tools/client-runtime/fork/live-voice-session";
import { Platform } from "nitro-ui-core";

import { readPreferences, savePreferences } from "../../state/preferences.ts";
import { getNativeVoice } from "../../state/voice.ts";
import {
  type MicrophoneEntry,
  microphoneOrder,
  preferredMicrophoneInput,
  rememberMicrophones,
} from "./microphonePriority.ts";

const NOISE_FLOOR_DECIBELS = -60;

/** Decibels to 0–1 above a -60 dB floor, the curve apps/mobile meters with. */
export function normalizeDecibels(decibels: number): number {
  if (!Number.isFinite(decibels) || decibels <= NOISE_FLOOR_DECIBELS) return 0;
  if (decibels >= 0) return 1;
  const floor = 10 ** (NOISE_FLOOR_DECIBELS / 20);
  return Math.sqrt((10 ** (decibels / 20) - floor) / (1 - floor));
}

export function deviceMicrophoneOrder(
  saved?: ReadonlyArray<MicrophoneEntry>,
): ReadonlyArray<MicrophoneEntry> {
  return microphoneOrder(saved, Platform.OS === "android" ? "android" : "ios");
}

export async function requestMicrophonePermission() {
  const voice = getNativeVoice();
  const current = voice.microphonePermission();
  if (current === "granted") return { granted: true, canAskAgain: true };
  if (current === "denied") return { granted: false, canAskAgain: false };
  return { granted: await voice.requestMicrophonePermission(), canAskAgain: false };
}

/** Opens the recording route and picks the user's preferred microphone on it. */
export async function selectMicrophone() {
  const voice = getNativeVoice();
  const knownOrder = deviceMicrophoneOrder(readPreferences().microphones);
  const allowBluetooth = !(Platform.OS === "ios" && knownOrder[0]?.kind === "builtIn");
  await voice.configureRecordingSession(allowBluetooth);
  const inputs = voice.availableInputs();
  const updatedOrder = rememberMicrophones(knownOrder, inputs);
  if (updatedOrder !== knownOrder) void savePreferences({ microphones: updatedOrder });
  return { inputUid: preferredMicrophoneInput(inputs, updatedOrder)?.uid ?? "", allowBluetooth };
}

let liveOwner: LiveVoiceMicrophoneOwner | null = null;
let liveClosing: Promise<void> = Promise.resolve();

export function claimLiveMicrophone(owner: LiveVoiceMicrophoneOwner): () => void {
  liveOwner = owner;
  return () => {
    if (liveOwner === owner) liveOwner = null;
  };
}

/** Keeps the next user of the microphone waiting until `closing` let go of the audio session. */
export function trackLiveMicrophoneClosing(closing: Promise<void>): void {
  const previous = liveClosing;
  liveClosing = Promise.all([previous, closing.catch(() => undefined)]).then(() => undefined);
}

export const liveMicrophoneClosed = (): Promise<void> => liveClosing;

/** Ends the live voice session, if one runs, and settles once its microphone is closed. */
export async function stopLiveMicrophone(): Promise<void> {
  await liveOwner?.stop();
  await liveClosing;
}
