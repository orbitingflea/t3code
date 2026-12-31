import { matchesLiveVoiceTarget } from "@t3tools/client-runtime/fork/live-voice-session";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  AlertCircleIcon,
  AudioLinesIcon,
  MicIcon,
  MicOffIcon,
  PhoneIcon,
  PhoneOffIcon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { ESCAPE_LAYER_SELECTOR } from "../../components/chat/composerFocusRedirect";
import {
  VOICE_LEVEL_PILL_METER,
  VOICE_LEVEL_PILL_SURFACE,
} from "../../components/chat/VoiceInputPill";
import { VoiceLevelLine } from "../../components/chat/VoiceLevelLine";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { textDirection } from "../../textDirection";
import { LiveVoiceFastIcon } from "./LiveVoiceFastIcon";
import { useLiveVoiceComposerShown } from "./liveVoiceFollow";
import {
  liveVoiceSession,
  type WebLiveVoiceSession,
  type WebLiveVoiceSnapshot,
} from "./liveVoiceSession";
import { SpokenCallSettingsPopover } from "./SpokenCallSettingsPopover";

function liveVoicePhaseLabel(snapshot: WebLiveVoiceSnapshot): string {
  const isSpoken = snapshot.mode === "spoken";
  const isFast = !isSpoken && snapshot.fastAgent;
  if (isSpoken && snapshot.assistantPlayback === "speaking") return "Assistant speaking";
  if (isSpoken && snapshot.assistantPlayback === "synthesizing") return "Preparing reply…";
  switch (snapshot.phase) {
    case "preparing":
      return isSpoken
        ? "Preparing voice call…"
        : isFast
          ? "Preparing live voice fast…"
          : "Preparing live voice…";
    case "listening":
      return "Listening";
    case "speaking":
      return "Speaking";
    case "checking_pause":
      return "Checking pause…";
    case "sending":
      return "Sending…";
    case "muted":
      return "Muted";
    case "error":
      return isSpoken ? "Voice call error" : isFast ? "Live voice fast error" : "Live voice error";
    case "idle":
      return "";
  }
}

function useLiveVoiceEscapeListener(
  targetWindow: Window | null,
  controller: WebLiveVoiceSession,
  enabled: boolean,
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to capture-phase Escape only while live voice is active in this window
  useEffect(() => {
    if (!enabled || !targetWindow) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        targetWindow.document.querySelector(ESCAPE_LAYER_SELECTOR) !== null
      ) {
        return;
      }
      const stoppedPlayback = controller.stopAssistantPlayback();
      const canceledUtterance = controller.cancelUtteranceToDraft();
      if (stoppedPlayback || canceledUtterance) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    targetWindow.addEventListener("keydown", onKeyDown, true);
    return () => targetWindow.removeEventListener("keydown", onKeyDown, true);
  }, [controller, enabled, targetWindow]);
}

export function DockedLiveVoiceBar(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly controller?: WebLiveVoiceSession;
}) {
  const controller = props.controller ?? liveVoiceSession;
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const ownerWindow = useOwnerWindow();

  const matchesHere =
    snapshot.phase !== "idle" &&
    !snapshot.hangingUp &&
    matchesLiveVoiceTarget(snapshot.target, props.environmentId, props.threadId);
  const isPopoutWindow = typeof window !== "undefined" && ownerWindow !== window;
  useLiveVoiceEscapeListener(
    ownerWindow,
    controller,
    isPopoutWindow && matchesHere && snapshot.phase !== "error",
  );

  if (!matchesHere) {
    return null;
  }

  const isSpoken = snapshot.mode === "spoken";
  const isFast = !isSpoken && snapshot.fastAgent;
  const isError = snapshot.phase === "error";
  const isMuted = snapshot.phase === "muted";
  const isPreparing = snapshot.phase === "preparing";
  const isAssistantBusy = isSpoken && snapshot.assistantPlayback !== "idle";
  const isBusy =
    isPreparing ||
    snapshot.phase === "checking_pause" ||
    snapshot.phase === "sending" ||
    snapshot.assistantPlayback === "synthesizing";
  const showMeter = !isError && !isPreparing && !isMuted;
  const statusText = snapshot.error ?? liveVoicePhaseLabel(snapshot);

  return (
    <ComposerBanner.Attachment
      data-live-voice-bar="docked"
      className="transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none"
    >
      <ComposerBanner.Root
        role="toolbar"
        aria-label={isSpoken ? "Voice call" : isFast ? "Live voice fast" : "Live voice"}
        variant={isError || snapshot.error ? "error" : "default"}
      >
        <ComposerBanner.Row>
          <ComposerBanner.Content className="min-w-0 gap-1.5">
            {isError || snapshot.error ? (
              <AlertCircleIcon className="size-3.5 shrink-0 text-destructive" aria-hidden />
            ) : isBusy ? (
              <Spinner aria-hidden size="sm" tone="muted" />
            ) : snapshot.assistantPlayback === "speaking" ? (
              <Volume2Icon className="size-3.5 shrink-0 text-foreground" aria-hidden />
            ) : isMuted ? (
              <MicOffIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            ) : isSpoken ? (
              <PhoneIcon className="size-3.5 shrink-0 text-foreground" aria-hidden />
            ) : isFast ? (
              <LiveVoiceFastIcon className="size-3.5 shrink-0 text-foreground" aria-hidden />
            ) : (
              <AudioLinesIcon className="size-3.5 shrink-0 text-foreground" aria-hidden />
            )}
            <span
              role="status"
              className="min-w-0 truncate py-1 font-medium [text-box:trim-both_cap_alphabetic]"
            >
              {statusText}
            </span>
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="flex-nowrap gap-1">
            {showMeter ? (
              <VoiceLevelLine
                subscribe={controller.subscribeLevel}
                history={controller.getLevelHistory()}
                fadeEdges="symmetric"
                className={cn(VOICE_LEVEL_PILL_METER, "w-14 text-foreground sm:w-20")}
              />
            ) : null}
            {snapshot.error && !isError ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Dismiss error"
                    onClick={() => controller.dismissError()}
                  />
                }
                label="Dismiss error"
              >
                <XIcon />
              </SharedTooltipTrigger>
            ) : null}
            {isError ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Dismiss live voice error"
                    onClick={() => controller.dismissError()}
                  />
                }
                label="Dismiss"
              >
                <XIcon />
              </SharedTooltipTrigger>
            ) : (
              <>
                {isAssistantBusy ? (
                  <SharedTooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label="Stop speaking"
                        onClick={() => controller.stopAssistantPlayback()}
                      />
                    }
                    label="Stop speaking"
                  >
                    <VolumeXIcon />
                  </SharedTooltipTrigger>
                ) : null}
                {isSpoken ? (
                  <SpokenCallSettingsPopover
                    environmentId={props.environmentId}
                    controller={controller}
                    triggerSize="icon-xs"
                    side="top"
                  />
                ) : null}
                <SharedTooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant={isMuted ? "secondary" : "ghost"}
                      aria-label={isMuted ? "Unmute live voice" : "Mute live voice"}
                      aria-pressed={isMuted}
                      disabled={isPreparing}
                      onClick={() => controller.toggleMute()}
                    />
                  }
                  label={isMuted ? "Unmute" : "Mute"}
                >
                  {isMuted ? <MicOffIcon /> : <MicIcon />}
                </SharedTooltipTrigger>
                <SharedTooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="destructive-subtle"
                      aria-label="Hang up live voice"
                      onClick={() => void controller.hangUp()}
                    />
                  }
                  label="Hang up"
                >
                  <PhoneOffIcon />
                </SharedTooltipTrigger>
              </>
            )}
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

/**
 * Floating global call bar shown when live voice is bound to an off-screen thread or while a modal
 * is open, plus the main-window Escape listener that turns active speech into a composer draft.
 */
export function GlobalLiveVoiceBar(props: {
  readonly hidden?: boolean;
  readonly controller?: WebLiveVoiceSession;
}) {
  const hidden = props.hidden ?? false;
  const controller = props.controller ?? liveVoiceSession;
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const presented = useLiveVoiceComposerShown(snapshot.target);
  const listenEscape = !hidden && snapshot.phase !== "idle" && snapshot.phase !== "error";

  useLiveVoiceEscapeListener(
    typeof window === "undefined" ? null : window,
    controller,
    listenEscape,
  );

  if (hidden || snapshot.phase === "idle" || snapshot.hangingUp || !snapshot.target || presented) {
    return null;
  }

  const { target } = snapshot;
  const isSpoken = snapshot.mode === "spoken";
  const isFast = !isSpoken && snapshot.fastAgent;
  const isError = snapshot.phase === "error";
  const hasError = isError || snapshot.error !== null;
  const isMuted = snapshot.phase === "muted";
  const isPreparing = snapshot.phase === "preparing";
  const isAssistantBusy = isSpoken && snapshot.assistantPlayback !== "idle";
  const showMeter = !hasError && !isPreparing && !isMuted && !isAssistantBusy;

  return (
    <div
      data-live-voice-bar="floating"
      className="pointer-events-none fixed inset-x-0 top-13 z-100 flex justify-center px-4 sm:top-3"
    >
      <div
        role="toolbar"
        aria-label={isSpoken ? "Voice call" : isFast ? "Live voice fast" : "Live voice"}
        className={cn(
          VOICE_LEVEL_PILL_SURFACE,
          "pointer-events-auto flex max-w-full items-center gap-1 rounded-full p-0.5 [-webkit-app-region:no-drag]",
          "origin-top transition-[opacity,translate,scale] duration-260 ease-out starting:-translate-y-[3px] starting:scale-94 starting:opacity-0 motion-reduce:transition-none",
        )}
      >
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="sm-pill"
              variant="ghost"
              onClick={() => target.open()}
              className="min-w-0 max-w-36 shrink sm:max-w-52"
            />
          }
          label={`Open ${target.label}`}
        >
          {isSpoken ? (
            <PhoneIcon className="shrink-0" aria-hidden />
          ) : isFast ? (
            <LiveVoiceFastIcon className="shrink-0" aria-hidden />
          ) : (
            <AudioLinesIcon className="shrink-0" aria-hidden />
          )}
          <span className="truncate" dir={textDirection(target.label)}>
            {target.label}
          </span>
        </SharedTooltipTrigger>

        {hasError ? (
          <span role="status" className="min-w-0 max-w-44 truncate px-1.5 text-xs text-destructive">
            {snapshot.error ??
              (isSpoken
                ? "Voice call error"
                : isFast
                  ? "Live voice fast error"
                  : "Live voice error")}
          </span>
        ) : isPreparing ? (
          <span
            role="status"
            aria-label={
              isSpoken
                ? "Preparing voice call…"
                : isFast
                  ? "Preparing live voice fast…"
                  : "Preparing live voice…"
            }
            className="flex size-8 shrink-0 items-center justify-center sm:size-7"
          >
            <Spinner aria-hidden size="sm" tone="muted" />
          </span>
        ) : isAssistantBusy ? (
          <span role="status" className="px-1.5 text-xs text-foreground">
            {snapshot.assistantPlayback === "synthesizing" ? "Preparing reply…" : "Speaking"}
          </span>
        ) : showMeter ? (
          <VoiceLevelLine
            subscribe={controller.subscribeLevel}
            history={controller.getLevelHistory()}
            fadeEdges="symmetric"
            className={cn(VOICE_LEVEL_PILL_METER, "w-14 text-foreground sm:w-20")}
          />
        ) : (
          <span role="status" className="px-1.5 text-xs text-muted-foreground">
            Muted
          </span>
        )}

        {snapshot.error && !isError ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm-pill"
                variant="ghost"
                aria-label="Dismiss error"
                onClick={() => controller.dismissError()}
                className="shrink-0"
              />
            }
            label="Dismiss error"
          >
            <XIcon />
          </SharedTooltipTrigger>
        ) : null}

        {isError ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm-pill"
                variant="ghost"
                aria-label="Dismiss live voice error"
                onClick={() => controller.dismissError()}
                className="shrink-0"
              />
            }
            label="Dismiss"
          >
            <XIcon />
          </SharedTooltipTrigger>
        ) : (
          <>
            {isAssistantBusy ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-sm-pill"
                    variant="ghost"
                    aria-label="Stop speaking"
                    onClick={() => controller.stopAssistantPlayback()}
                    className="shrink-0"
                  />
                }
                label="Stop speaking"
              >
                <VolumeXIcon />
              </SharedTooltipTrigger>
            ) : null}
            {isSpoken ? (
              <SpokenCallSettingsPopover
                environmentId={target.environmentId}
                controller={controller}
                triggerSize="icon-sm-pill"
                side="bottom"
              />
            ) : null}
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm-pill"
                  variant={isMuted ? "secondary" : "ghost"}
                  aria-label={isMuted ? "Unmute live voice" : "Mute live voice"}
                  aria-pressed={isMuted}
                  disabled={isPreparing}
                  onClick={() => controller.toggleMute()}
                  className="shrink-0"
                />
              }
              label={isMuted ? "Unmute" : "Mute"}
            >
              {isMuted ? <MicOffIcon /> : <MicIcon />}
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm-pill"
                  variant="ghost-destructive"
                  aria-label="Hang up live voice"
                  onClick={() => void controller.hangUp()}
                  className="shrink-0"
                />
              }
              label="Hang up"
            >
              <PhoneOffIcon />
            </SharedTooltipTrigger>
          </>
        )}
      </div>
    </div>
  );
}
