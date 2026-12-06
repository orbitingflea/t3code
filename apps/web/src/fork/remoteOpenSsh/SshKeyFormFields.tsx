import { ChevronDownIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";

import { SSH_KEY_COMMANDS } from "./sshKeyValidation";
import type { SshOnboardingCopy } from "./sshOnboardingCopy";
import type { KeyFormState, SshOnboardingDialogEvent } from "./sshOnboardingMachine";

export function SshKeyFormFields({
  form,
  copy,
  dispatch,
  idPrefix,
}: {
  readonly form: KeyFormState;
  readonly copy: SshOnboardingCopy;
  readonly dispatch: (event: SshOnboardingDialogEvent) => void;
  readonly idPrefix: string;
}) {
  const ghInputRef = useRef<HTMLInputElement | null>(null);
  const pkInputRef = useRef<HTMLTextAreaElement | null>(null);
  const alertSlotRef = useRef<HTMLDivElement | null>(null);
  const prevPrivateKeyRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const ghInputId = `${idPrefix}-gh-input`;
  const pkInputId = `${idPrefix}-pk-input`;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the inline private-key warning into view directly under the textarea when newly triggered
  useEffect(() => {
    const wasDetected = prevPrivateKeyRef.current;
    prevPrivateKeyRef.current = form.privateKeyDetected;
    if (form.privateKeyDetected && !wasDetected) {
      const slot = alertSlotRef.current;
      if (slot && typeof slot.scrollIntoView === "function") {
        slot.scrollIntoView({ block: "nearest" });
      }
    }
  }, [form.privateKeyDetected]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans up the copied-command feedback timer on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyCommand = () => {
    const command = SSH_KEY_COMMANDS[form.cmdOs];
    const markCopied = () => {
      setCopiedCmd(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedCmd(false);
        copyTimerRef.current = null;
      }, 2000);
    };
    void writeTextToClipboard(command).then(markCopied, markCopied);
  };

  const renderAlert = () => {
    if (form.tab === "pubkey" && form.privateKeyDetected) {
      return (
        <div
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
          data-slot="ssh-private-key-alert"
          role="alert"
        >
          <div className="flex items-center justify-between gap-2.5">
            <span className="leading-snug">{copy.privateKeyAlert}</span>
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                dispatch({ type: "clear-pubkey-input" });
                pkInputRef.current?.focus();
              }}
            >
              {copy.clearButton}
            </Button>
          </div>
        </div>
      );
    }
    if (form.errorMsg.length > 0) {
      return (
        <div
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
          role="alert"
        >
          {form.errorMsg}
        </div>
      );
    }
    if (form.tab === "github" && form.noKeyUser.length > 0) {
      return (
        <div
          className="rounded-lg border border-info/30 bg-info/10 px-3 py-2.5 text-sm text-foreground"
          data-slot="ssh-github-no-keys-alert"
          role="alert"
        >
          {copy.githubNoKeysNotice(form.noKeyUser)}
        </div>
      );
    }
    return null;
  };

  const cmdHelperBlock = (
    <div className="space-y-2" data-slot="ssh-cmd-helper">
      <button
        aria-expanded={form.showCmdHelper}
        className="inline-flex w-full cursor-pointer items-center gap-1.5 py-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        type="button"
        onClick={() => dispatch({ type: "toggle-cmd-helper" })}
      >
        <span>{copy.cmdHelperToggle}</span>
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 transition-transform",
            form.showCmdHelper && "rotate-180",
          )}
        />
      </button>
      {form.showCmdHelper ? (
        <div className="space-y-2 rounded-lg border border-border bg-muted/60 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              aria-label={copy.cmdHelperOsTabsLabel}
              className="inline-flex flex-wrap gap-1"
              role="tablist"
            >
              <button
                aria-selected={form.cmdOs === "unix"}
                className={cn(
                  "cursor-pointer rounded-md px-2 py-1 text-xs transition-colors",
                  form.cmdOs === "unix"
                    ? "bg-background font-medium text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
                role="tab"
                type="button"
                onClick={() => {
                  setCopiedCmd(false);
                  dispatch({ type: "set-cmd-os", os: "unix" });
                }}
              >
                {copy.cmdOsUnix}
              </button>
              <button
                aria-selected={form.cmdOs === "windows"}
                className={cn(
                  "cursor-pointer rounded-md px-2 py-1 text-xs transition-colors",
                  form.cmdOs === "windows"
                    ? "bg-background font-medium text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
                role="tab"
                type="button"
                onClick={() => {
                  setCopiedCmd(false);
                  dispatch({ type: "set-cmd-os", os: "windows" });
                }}
              >
                {copy.cmdOsWindows}
              </button>
            </div>
            <Button size="xs" variant="outline" onClick={handleCopyCommand}>
              {copiedCmd ? copy.copiedButton : copy.copyButton}
            </Button>
          </div>
          <pre className="m-0 overflow-x-auto rounded-md border border-border bg-background px-2.5 py-2 font-mono text-xs leading-relaxed text-foreground">
            {SSH_KEY_COMMANDS[form.cmdOs]}
          </pre>
          <p className="m-0 text-xs leading-relaxed text-muted-foreground">
            {form.cmdOs === "unix" ? copy.cmdUnixNote : copy.cmdWindowsNote}
          </p>
        </div>
      ) : null}
    </div>
  );

  const manualField = (
    <div className="space-y-2.5" data-slot="ssh-manual-field">
      <div className="space-y-1.5">
        <label className="block text-sm font-medium text-foreground" htmlFor={pkInputId}>
          {copy.pubkeyLabel}
        </label>
        <Textarea
          aria-invalid={form.privateKeyDetected || form.errorMsg.length > 0}
          disabled={form.submitting}
          id={pkInputId}
          placeholder="ssh-ed25519 AAAA..."
          ref={pkInputRef}
          rows={3}
          size="sm"
          value={form.pubkeyInput}
          onChange={(event) => dispatch({ type: "set-pubkey-input", value: event.target.value })}
        />
        <p className="m-0 text-xs leading-relaxed text-muted-foreground">{copy.pubkeyHelp}</p>
      </div>
      <div ref={alertSlotRef}>{renderAlert()}</div>
    </div>
  );

  return (
    <div className="space-y-3.5">
      <div
        aria-label={copy.tabListLabel}
        className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted p-0.5"
        role="tablist"
      >
        <button
          aria-selected={form.tab === "github"}
          className={cn(
            "min-h-8 cursor-pointer rounded-md px-2.5 text-sm font-medium transition-colors",
            form.tab === "github"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
          role="tab"
          type="button"
          onClick={() => {
            dispatch({ type: "set-tab", tab: "github" });
            window.setTimeout(() => ghInputRef.current?.focus(), 0);
          }}
        >
          {copy.tabGitHub}
        </button>
        <button
          aria-selected={form.tab === "pubkey"}
          className={cn(
            "min-h-8 cursor-pointer rounded-md px-2.5 text-sm font-medium transition-colors",
            form.tab === "pubkey"
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
          role="tab"
          type="button"
          onClick={() => {
            dispatch({ type: "set-tab", tab: "pubkey" });
            window.setTimeout(() => pkInputRef.current?.focus(), 0);
          }}
        >
          {copy.tabPublicKey}
        </button>
      </div>

      {form.tab === "github" ? (
        <div className="space-y-2.5">
          <div className="space-y-1.5">
            <label className="block text-sm font-medium text-foreground" htmlFor={ghInputId}>
              {copy.githubUsernameLabel}
            </label>
            <div className="flex items-stretch overflow-hidden rounded-lg border border-input bg-background shadow-xs/5 focus-within:border-ring focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/24 dark:bg-input/32">
              <span className="inline-flex select-none items-center border-r border-border bg-muted px-2.5 text-xs text-muted-foreground">
                github.com/
              </span>
              <Input
                autoComplete="off"
                className="flex-1"
                disabled={form.submitting}
                id={ghInputId}
                placeholder="username"
                ref={ghInputRef}
                type="text"
                unstyled
                value={form.githubInput}
                onChange={(event) =>
                  dispatch({ type: "set-github-input", value: event.target.value })
                }
              />
            </div>
            <p className="m-0 text-xs leading-relaxed text-muted-foreground">
              {copy.githubUsernameHelp}
            </p>
          </div>
          <div ref={alertSlotRef}>{renderAlert()}</div>
        </div>
      ) : form.cmdHelperOnTop ? (
        <>
          {cmdHelperBlock}
          {manualField}
        </>
      ) : (
        <>
          {manualField}
          {cmdHelperBlock}
        </>
      )}
    </div>
  );
}
