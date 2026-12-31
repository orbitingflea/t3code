import { isLiveVoiceActiveIn } from "@t3tools/client-runtime/fork/live-voice-session";
import type { LiveVoiceReplyMode } from "@t3tools/contracts/fork/voiceTurnEndpoint";
import { AudioLinesIcon, PhoneIcon } from "lucide-react";
import { useSyncExternalStore, type PointerEvent } from "react";

import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { LiveVoiceFastIcon } from "./LiveVoiceFastIcon";
import { raiseLiveVoiceComposer } from "./liveVoiceFollow";
import { liveVoiceSession, type WebLiveVoiceSession } from "./liveVoiceSession";
import { createLiveVoiceTarget, type LiveVoiceTargetInput } from "./liveVoiceTarget";

const keepFocus = (event: PointerEvent) => event.preventDefault();

export interface LiveVoiceToggleButtonProps extends LiveVoiceTargetInput {
  readonly disabledReason: string | null;
  readonly controller?: WebLiveVoiceSession;
  readonly mode?: LiveVoiceReplyMode;
  readonly fastAgent?: boolean;
  readonly tooltipHint?: string | undefined;
}

export function LiveVoiceToggleButton(props: LiveVoiceToggleButtonProps) {
  const controller = props.controller ?? liveVoiceSession;
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const mode: LiveVoiceReplyMode = props.mode ?? "text";
  const isSpoken = mode === "spoken";
  const fastAgent = !isSpoken && props.fastAgent === true;

  const isActiveHere =
    snapshot.mode === mode &&
    snapshot.fastAgent === fastAgent &&
    isLiveVoiceActiveIn(snapshot, props.environmentId, props.threadId);
  const disabledReason = isActiveHere ? null : props.disabledReason;
  const startLabel = isSpoken
    ? "Start voice call"
    : fastAgent
      ? "Start live voice fast"
      : "Start live voice";
  const endLabel = isSpoken
    ? "End voice call"
    : fastAgent
      ? "End live voice fast"
      : "End live voice";
  const label = isActiveHere ? endLabel : startLabel;

  const handleClick = () => {
    if (isActiveHere) {
      void controller.hangUp();
      return;
    }
    if (disabledReason !== null) return;
    const target = createLiveVoiceTarget(props);
    if (target === null) return;
    raiseLiveVoiceComposer(target);
    void controller.start(target, { mode, fastAgent });
  };

  const tooltipLabel =
    !isActiveHere && props.tooltipHint ? (
      <>
        <div>{disabledReason ?? label}</div>
        <div>{props.tooltipHint}</div>
      </>
    ) : (
      (disabledReason ?? label)
    );

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-sm"
          variant={isActiveHere ? "secondary" : "ghost"}
          aria-label={label}
          aria-pressed={isActiveHere}
          aria-disabled={disabledReason !== null || undefined}
          aria-description={disabledReason ?? undefined}
          onPointerDown={keepFocus}
          onClick={handleClick}
          className="shrink-0"
        />
      }
      label={tooltipLabel}
    >
      {isSpoken ? <PhoneIcon /> : fastAgent ? <LiveVoiceFastIcon /> : <AudioLinesIcon />}
    </SharedTooltipTrigger>
  );
}
