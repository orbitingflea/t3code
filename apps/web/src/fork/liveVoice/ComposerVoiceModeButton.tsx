import {
  resolveComposerVoiceMode,
  type ComposerVoiceMode,
} from "@t3tools/client-runtime/fork/composer-voice-mode";
import { matchesLiveVoiceTarget } from "@t3tools/client-runtime/fork/live-voice-session";
import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { AudioLinesIcon, ChevronDownIcon, MicIcon, PhoneIcon } from "lucide-react";
import { useRef, useState, useSyncExternalStore, type MouseEvent } from "react";

import { ComposerSpeechControls } from "../../components/chat/ComposerSpeechButton";
import { useComposerMenuProps } from "../../components/chat/composerEventScope";
import { Button } from "../../components/ui/button";
import { Group } from "../../components/ui/group";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../../components/ui/menu";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { resolveLiveVoiceDisabledReason, useComposerVoiceMode } from "./composerVoiceMode";
import { liveVoiceSession } from "./liveVoiceSession";
import { LiveVoiceToggleButton, type LiveVoiceToggleButtonProps } from "./LiveVoiceToggleButton";

type DownloadProgress = { downloaded: number; total: number } | null;

export interface ComposerVoiceDictationProps {
  readonly shown: boolean;
  readonly download: DownloadProgress;
  readonly state: VoiceInputState;
  readonly shortcutLabel?: string | null | undefined;
  readonly rawAudio?: boolean | undefined;
  readonly recordingEscapeHint?: string | undefined;
  readonly disabled: boolean;
  readonly onStart: () => void;
  readonly onPrewarm?: (() => void) | undefined;
  readonly onStop: () => void;
  readonly onCancel: () => void;
  readonly onSkipPostProcessing: () => void;
}

export interface ComposerVoiceLiveProps extends Omit<
  LiveVoiceToggleButtonProps,
  "mode" | "tooltipHint" | "disabledReason"
> {
  readonly allowed: boolean;
  readonly acceptsAudio: boolean;
  readonly pendingNewWorktree?: boolean | undefined;
  readonly sendDisabledReason: string | null;
  readonly blockClearsItself: boolean;
  readonly disabled: boolean;
}

export interface ComposerVoiceModeButtonProps {
  readonly dictation: ComposerVoiceDictationProps;
  readonly liveVoice: ComposerVoiceLiveProps;
}

const VOICE_MODE_ORDER: ReadonlyArray<ComposerVoiceMode> = [
  "dictation",
  "live-voice",
  "voice-call",
];

const VOICE_MODE_META: Record<
  ComposerVoiceMode,
  { readonly label: string; readonly description: string }
> = {
  dictation: {
    label: "Voice input",
    description: "Record one message",
  },
  "live-voice": {
    label: "Live voice",
    description: "Hands-free talk, text replies",
  },
  "voice-call": {
    label: "Voice call",
    description: "Hands-free talk, spoken replies",
  },
};

function VoiceModeOptionIcon(props: { readonly mode: ComposerVoiceMode }) {
  switch (props.mode) {
    case "dictation":
      return <MicIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />;
    case "live-voice":
      return (
        <AudioLinesIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      );
    case "voice-call":
      return <PhoneIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />;
  }
}

export function ComposerVoiceModeButton(props: ComposerVoiceModeButtonProps) {
  const { dictation, liveVoice } = props;
  const controller = liveVoice.controller ?? liveVoiceSession;
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [preferredMode, setPreferredMode] = useComposerVoiceMode();
  const [menuOpen, setMenuOpen] = useState(false);
  const groupRef = useRef<HTMLDivElement>(null);
  const composerMenuProps = useComposerMenuProps();

  const dictationActive = dictation.state.phase !== "idle" && dictation.state.phase !== "error";
  const activeLiveMode =
    snapshot.phase !== "idle" &&
    snapshot.phase !== "error" &&
    matchesLiveVoiceTarget(snapshot.target, liveVoice.environmentId, liveVoice.threadId)
      ? snapshot.mode === "spoken"
        ? "voice-call"
        : "live-voice"
      : null;

  const liveVoiceDisabledReason = resolveLiveVoiceDisabledReason({
    pendingNewWorktree: liveVoice.pendingNewWorktree === true,
    acceptsAudio: liveVoice.acceptsAudio,
    sendDisabledReason: liveVoice.sendDisabledReason,
    disabled: liveVoice.disabled,
    threadId: liveVoice.threadId,
  });
  const liveVoiceAvailable =
    liveVoice.acceptsAudio &&
    liveVoice.pendingNewWorktree !== true &&
    (liveVoiceDisabledReason === null || liveVoice.blockClearsItself);

  const resolution = resolveComposerVoiceMode({
    preferredMode,
    dictationShown: dictation.shown,
    dictationCanStart: dictation.shown && !dictation.disabled,
    dictationActive,
    liveVoiceAllowed: liveVoice.allowed,
    liveVoiceAvailable,
    activeLiveMode,
  });

  if (resolution.effectiveMode === null) {
    return null;
  }

  const effectiveMode = resolution.effectiveMode;
  const primaryIsActiveLive = activeLiveMode !== null && effectiveMode === activeLiveMode;
  const liveToggleProps: Omit<LiveVoiceToggleButtonProps, "mode"> = {
    environmentId: liveVoice.environmentId,
    threadId: liveVoice.threadId,
    ownerKey: liveVoice.ownerKey,
    label: liveVoice.label,
    draftTarget: liveVoice.draftTarget,
    disabledReason: liveVoiceDisabledReason,
    modelSelection: liveVoice.modelSelection,
    lockedProvider: liveVoice.lockedProvider,
    runtimeMode: liveVoice.runtimeMode,
    draftSeed: liveVoice.draftSeed,
    openDraftRoute: liveVoice.openDraftRoute,
    ...(liveVoice.openServerThread ? { openServerThread: liveVoice.openServerThread } : {}),
    ...(liveVoice.controller ? { controller: liveVoice.controller } : {}),
    ...(resolution.showSwitcher ? { tooltipHint: "Right-click to switch mode" } : {}),
  };

  const primaryButton =
    effectiveMode === "dictation" ? (
      <ComposerSpeechControls
        floatingStatus
        download={dictation.download}
        state={dictation.state}
        shortcutLabel={dictation.shortcutLabel}
        rawAudio={dictation.rawAudio}
        recordingEscapeHint={dictation.recordingEscapeHint}
        disabled={dictation.disabled}
        onStart={dictation.onStart}
        onPrewarm={dictation.onPrewarm}
        onStop={dictation.onStop}
        onCancel={dictation.onCancel}
        onSkipPostProcessing={dictation.onSkipPostProcessing}
      />
    ) : (
      <LiveVoiceToggleButton
        {...liveToggleProps}
        mode={effectiveMode === "voice-call" ? "spoken" : "text"}
      />
    );

  if (!resolution.showSwitcher) {
    return primaryButton;
  }

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    setMenuOpen(true);
  };

  return (
    <Group
      ref={groupRef}
      aria-label="Voice mode"
      data-composer-voice-mode={effectiveMode}
      data-composer-voice-preferred={preferredMode}
      onContextMenu={handleContextMenu}
      className="shrink-0"
    >
      {primaryButton}
      <Menu open={menuOpen} onOpenChange={setMenuOpen}>
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant={primaryIsActiveLive ? "secondary" : "ghost"}
                  aria-label="Switch voice mode"
                  className="w-5 sm:w-4"
                />
              }
            />
          }
          label="Switch voice mode"
        >
          <ChevronDownIcon className="size-3" aria-hidden="true" />
        </SharedTooltipTrigger>
        <MenuPopup side="top" align="end" anchor={groupRef} width="content" {...composerMenuProps}>
          <MenuRadioGroup
            aria-label="Voice mode"
            value={effectiveMode}
            onValueChange={(value) => {
              if (value === "dictation" || value === "live-voice" || value === "voice-call") {
                setPreferredMode(value);
              }
            }}
          >
            {VOICE_MODE_ORDER.map((mode) => {
              const meta = VOICE_MODE_META[mode];
              const isDictation = mode === "dictation";
              const disabledReason = isDictation
                ? dictation.shown
                  ? null
                  : "Unavailable"
                : activeLiveMode === mode
                  ? null
                  : liveVoiceDisabledReason;
              const optionDisabled = disabledReason !== null;
              return (
                <MenuRadioItem key={mode} value={mode} disabled={optionDisabled} closeOnClick>
                  <span className="flex min-w-44 items-center gap-2.5 py-0.5">
                    <VoiceModeOptionIcon mode={mode} />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="text-sm leading-tight font-medium">{meta.label}</span>
                      <span className="text-xs leading-tight text-muted-foreground">
                        {disabledReason ?? meta.description}
                      </span>
                    </span>
                    <MenuRadioItemIndicator className="ms-1" />
                  </span>
                </MenuRadioItem>
              );
            })}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </Group>
  );
}
