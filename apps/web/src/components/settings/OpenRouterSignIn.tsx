import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  finishOpenRouterSignIn,
  getOpenRouterSignInStatus,
  isOpenRouterSignInError,
  startOpenRouterSignIn,
} from "@t3tools/client-runtime/voice-input";
import type { OpenRouterSignInStatus } from "@t3tools/contracts/speech";
import { useGT } from "gt-react";
<<<<<<< origin/main
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
=======
import { useEffect, useId, useState } from "react";
import { subscribeDocumentReturn } from "../../lib/documentActivity";
>>>>>>> upstream/main
import { ensureLocalApi } from "../../localApi";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { OpenRouterIcon } from "../Icons";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "starting" }
  | { readonly kind: "waiting"; readonly state: string }
  | { readonly kind: "code"; readonly state: string }
  | { readonly kind: "finishing"; readonly state: string };

type ActiveRequest = {
  readonly kind: "starting" | "waiting" | "finishing";
  readonly controller: AbortController;
};

/**
 * Signs in with OpenRouter, which creates a key for the environment. OpenRouter returns to the
 * environment when it can; otherwise it shows a code to paste here.
 */
export function OpenRouterSignIn({
  prepared,
  disabled,
  onSignedIn,
}: {
  readonly prepared: PreparedConnection;
  readonly disabled?: boolean;
  readonly onSignedIn: () => void;
}) {
  const gt = useGT();
  const codeId = useId();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const active = useRef<ActiveRequest | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Abort in-flight sign-in requests on unmount.
  useEffect(
    () => () => {
      active.current?.controller.abort();
      active.current = null;
    },
    [],
  );

  const start = async () => {
    if (disabled || active.current?.kind === "starting" || active.current?.kind === "finishing")
      return;
    active.current?.controller.abort();
    const current: ActiveRequest = { kind: "starting", controller: new AbortController() };
    active.current = current;
    setError("");
    setPhase({ kind: "starting" });
    try {
      const signIn = await runEnvironmentSpeech(startOpenRouterSignIn(prepared), {
        signal: current.controller.signal,
      });
      if (active.current !== current) return;
      await ensureLocalApi().shell.openExternal(signIn.authorizationUrl);
      if (active.current !== current) return;
      active.current = null;
      setPhase({ kind: signIn.pasteCode ? "code" : "waiting", state: signIn.state });
    } catch {
      if (active.current !== current) return;
      active.current = null;
      setError(gt`Couldn’t start signing in with OpenRouter. Try again.`);
      setPhase({ kind: "idle" });
    }
  };

  const waitingFor = phase.kind === "waiting" ? phase.state : null;
  const onStatus = useEffectEvent((status: OpenRouterSignInStatus["status"]) => {
    if (status === "signed-in") {
      setPhase({ kind: "idle" });
      return onSignedIn();
    }
    if (status === "pending") return;
    setError(
      status === "rejected"
        ? gt`OpenRouter didn’t accept this sign-in. Sign in again.`
        : status === "unavailable"
          ? gt`Couldn’t reach OpenRouter. Try again.`
          : gt`This OpenRouter sign-in expired. Sign in again.`,
    );
    setPhase({ kind: "idle" });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- OpenRouter finishes in another tab or the system browser; coming back is when the sign-in may have finished.
  useEffect(() => {
    if (waitingFor === null) return;
    // Asks about this sign-in, not whether a key exists, so replacing a saved key works too.
    const check = () => {
<<<<<<< origin/main
      if (active.current !== null || document.visibilityState !== "visible") return;
      const current: ActiveRequest = { kind: "waiting", controller: new AbortController() };
      active.current = current;
      void runEnvironmentSpeech(getOpenRouterSignInStatus(prepared, waitingFor), {
        signal: current.controller.signal,
      }).then(
=======
      if (checking) return;
      checking = true;
      void runEnvironmentSpeech(getOpenRouterSignInStatus(prepared, waitingFor)).then(
>>>>>>> upstream/main
        ({ status }) => {
          if (active.current !== current) return;
          active.current = null;
          onStatus(status);
        },
        () => {
          // Checked again the next time this window comes back.
          if (active.current === current) active.current = null;
        },
      );
    };
<<<<<<< origin/main
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      if (active.current?.kind === "waiting") {
        active.current.controller.abort();
        active.current = null;
      }
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [waitingFor, prepared]);
=======
    return subscribeDocumentReturn(check);
  }, [waitingFor, prepared, onSignedIn, gt]);
>>>>>>> upstream/main

  const finish = async (state: string) => {
    const trimmed = code.trim();
    if (disabled || !trimmed || active.current !== null) return;
    const current: ActiveRequest = { kind: "finishing", controller: new AbortController() };
    active.current = current;
    setError("");
    setPhase({ kind: "finishing", state });
    try {
      await runEnvironmentSpeech(finishOpenRouterSignIn(prepared, state, trimmed), {
        signal: current.controller.signal,
      });
      if (active.current !== current) return;
      active.current = null;
      setCode("");
      setPhase({ kind: "idle" });
      onSignedIn();
    } catch (cause) {
      if (active.current !== current) return;
      active.current = null;
      if (isOpenRouterSignInError(cause)) {
        setCode("");
        setPhase({ kind: "idle" });
      } else {
        setPhase({ kind: "code", state });
      }
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : gt`OpenRouter didn’t accept this code. Sign in again.`,
      );
    }
  };

  if (phase.kind === "code" || phase.kind === "finishing") {
    const finishing = phase.kind === "finishing";
    return (
      <form
        className="grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void finish(phase.state);
        }}
      >
        <Label htmlFor={codeId}>{gt`Code from OpenRouter`}</Label>
        <div className="flex gap-2">
          <Input
            id={codeId}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            value={code}
            disabled={disabled || finishing}
            onChange={(event) => setCode(event.target.value)}
          />
          <Button type="submit" variant="outline" disabled={disabled || finishing || !code.trim()}>
            {gt`Finish`}
          </Button>
        </div>
        {error && (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <OrPasteKey />
      </form>
    );
  }

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Button
          type="button"
          variant="outline"
          disabled={disabled || phase.kind === "starting"}
          onClick={() => void start()}
        >
          <OpenRouterIcon aria-hidden />
          {phase.kind === "waiting" ? gt`Sign in again` : gt`Sign in with OpenRouter`}
        </Button>
        {phase.kind === "waiting" && (
          <p className="text-sm text-muted-foreground" role="status">
            {gt`Finish signing in on OpenRouter, then come back here.`}
          </p>
        )}
      </div>
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      <OrPasteKey />
    </div>
  );
}

/** Separates signing in from the key field below it, which is the other way to set up OpenRouter. */
function OrPasteKey() {
  const gt = useGT();
  return (
    <p className="flex items-center gap-3 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
      {gt`or paste an API key`}
    </p>
  );
}
