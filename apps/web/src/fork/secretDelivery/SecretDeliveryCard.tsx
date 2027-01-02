import {
  createSecretDeliveryCardController,
  SECRET_DELIVERY_MASK,
  secretDeliveryCardErrorMessage,
  secretDeliveryDisplay,
  secretDeliveryFields,
  secretDeliveryPrivacyLabel,
  secretDeliveryPrivacyNote,
  secretDeliveryReasonParts,
  type SecretDeliveryCardController,
  type SecretDeliveryCardState,
  type SecretDeliveryCopyAction,
  type SecretDeliveryFieldDisplay,
  type SecretDeliveryItem,
  type SecretDeliveryReadAction,
} from "@t3tools/client-runtime/fork/secret-delivery";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { T, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  LockIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useId, useState, useSyncExternalStore } from "react";
import { textDirection } from "~/textDirection";

import { WorkLogRow } from "../../components/chat/WorkLog";
import { Button } from "../../components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../../components/ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { focusedClipboard } from "../../threadPopoutStore";

export type { SecretDeliveryReadAction };

export const writeSecretToClipboard: SecretDeliveryCopyAction = async (text) => {
  if (typeof text === "string") {
    return writeTextToClipboard(text);
  }
  const clipboard = typeof navigator === "undefined" ? undefined : focusedClipboard();
  if (
    typeof window !== "undefined" &&
    typeof ClipboardItem !== "undefined" &&
    typeof clipboard?.write === "function"
  ) {
    const blob = text.then((value) => {
      if (value === null || value === "") {
        return Promise.reject(new Error("No secret value to copy."));
      }
      return new Blob([value], { type: "text/plain" });
    });
    void blob.catch(() => undefined);
    try {
      await clipboard.write([new ClipboardItem({ "text/plain": blob })]);
      const resolved = await text;
      return resolved !== null && resolved !== "";
    } catch {
      const resolved = await text;
      if (resolved === null) return false;
      return writeTextToClipboard(resolved);
    }
  }
  const resolved = await text;
  if (resolved === null) return false;
  return writeTextToClipboard(resolved);
};

function useSecretDeliveryCard(
  item: SecretDeliveryItem,
  canInteract: boolean,
): {
  readonly controller: SecretDeliveryCardController;
  readonly state: SecretDeliveryCardState;
} {
  const key = `${item.id}\u0000${item.expiresAt}\u0000${canInteract ? "1" : "0"}`;
  const [entry, setEntry] = useState(() => ({
    key,
    controller: createSecretDeliveryCardController({ expiresAt: item.expiresAt }),
  }));
  if (entry.key !== key) {
    setEntry({
      key,
      controller: createSecretDeliveryCardController({ expiresAt: item.expiresAt }),
    });
  }
  const state = useSyncExternalStore(
    entry.controller.subscribe,
    entry.controller.getSnapshot,
    entry.controller.getSnapshot,
  );
  return { controller: entry.controller, state };
}

function HostLink(props: { readonly href: string; readonly host: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <a
            href={props.href}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-0.5 font-medium text-foreground underline underline-offset-4"
          />
        }
      >
        {props.host}
        <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0" />
      </TooltipTrigger>
      <TooltipPopup variant="code" side="bottom">
        {props.href}
      </TooltipPopup>
    </Tooltip>
  );
}

export function SecretDeliveryCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretDeliveryItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const readDelivered = useAtomCommand(serverEnvironment.readDeliveredSecret, {
    label: "read delivered secret",
    reportFailure: false,
    reportDefect: false,
  });
  return (
    <SecretDeliveryCardView
      item={props.item}
      visibility={props.visibility}
      canRead={canRead}
      readSecret={() =>
        readDelivered({
          environmentId: props.environmentId,
          input: { threadId: props.item.threadId, turnItemId: props.item.id },
        })
      }
    />
  );
}

export function SecretDeliveryCardView(props: {
  readonly item: SecretDeliveryItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly canRead: boolean;
  readonly readSecret: SecretDeliveryReadAction;
}) {
  const { item } = props;
  const messages = useMessages();
  const { controller, state } = useSecretDeliveryCard(
    item,
    props.visibility === "local" && props.canRead,
  );
  const display = secretDeliveryDisplay(
    item,
    props.visibility,
    props.canRead,
    state.expired,
    messages,
  );

  if (display.kind !== "active") {
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<LockIcon className="size-3.5 text-icon-muted" aria-hidden />}
        wrapLabel
        label={
          <>
            <bdi dir={textDirection(item.label)}>{item.label}</bdi> · {display.label}
          </>
        }
      />
    );
  }

  return (
    <ActiveSecretDeliveryCard
      item={item}
      state={state}
      controller={controller}
      readSecret={props.readSecret}
    />
  );
}

function ActiveSecretDeliveryCard(props: {
  readonly item: SecretDeliveryItem;
  readonly state: SecretDeliveryCardState;
  readonly controller: SecretDeliveryCardController;
  readonly readSecret: SecretDeliveryReadAction;
}) {
  const { item, state, controller } = props;
  const messages = useMessages();
  const baseId = useId();
  const privacyId = `${baseId}-privacy`;

  const fields = secretDeliveryFields(item);
  const multiple = item.fields !== undefined;
  const reason = secretDeliveryReasonParts(item);
  const labelDirection = textDirection(item.label);
  const privacyLabel = secretDeliveryPrivacyLabel(messages);
  const privacyNote = secretDeliveryPrivacyNote(messages);
  const error = state.error === null ? null : secretDeliveryCardErrorMessage(state.error, messages);

  return (
    <div
      data-v2-item-type={item.type}
      className="flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1"
    >
      <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 py-1.5">
        <KeyRoundIcon aria-hidden className="size-4 shrink-0 text-warning" />
        <p dir={labelDirection} className="flex-1 truncate text-sm font-medium text-foreground">
          {item.label}
        </p>
        <span id={privacyId} className="sr-only">
          {privacyNote}
        </span>
        <Popover>
          <PopoverTrigger
            type="button"
            openOnHover
            aria-describedby={privacyId}
            className="-mx-1 max-w-3/5"
          >
            <span className="flex min-h-6 cursor-pointer items-center gap-1.5 px-1 text-xs text-muted-foreground hover:text-foreground">
              <ShieldCheckIcon className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">{privacyLabel}</span>
            </span>
          </PopoverTrigger>
          <PopoverPopup
            aria-label={item.label}
            side="top"
            align="end"
            width="sm"
            padding="compact"
            touchBackdrop
          >
            <p dir={labelDirection} className="text-sm font-medium wrap-anywhere">
              {item.label}
            </p>
            <p className="text-xs text-muted-foreground">{privacyNote}</p>
          </PopoverPopup>
        </Popover>
      </div>
      <div className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-2.5 pt-2 pb-2.5">
        {reason.before !== "" || reason.link !== null ? (
          <p
            dir={textDirection(item.reason)}
            className="min-w-0 px-1 text-sm wrap-anywhere whitespace-pre-line text-muted-foreground"
          >
            {reason.before}
            {reason.link !== null ? (
              <HostLink href={reason.link.href} host={reason.link.host} />
            ) : null}
            {reason.after}
          </p>
        ) : null}
        <div className="flex min-w-0 flex-col gap-2">
          {fields.map((field, index) => (
            <SecretDeliveryFieldRow
              key={field.key}
              id={`${baseId}-field-${index}`}
              field={field}
              showLabel={multiple}
              value={state.values?.[field.key]}
              revealed={state.revealedKeys.has(field.key)}
              copied={state.copiedKey === field.key}
              disabled={state.loading}
              onToggleReveal={() => void controller.toggleReveal(field.key, props.readSecret)}
              onCopy={() =>
                void controller.copyField(field.key, props.readSecret, writeSecretToClipboard)
              }
            />
          ))}
        </div>
        {error !== null ? (
          <p role="alert" className="px-1 text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function SecretDeliveryFieldRow(props: {
  readonly id: string;
  readonly field: SecretDeliveryFieldDisplay;
  readonly showLabel: boolean;
  readonly value: string | undefined;
  readonly revealed: boolean;
  readonly copied: boolean;
  readonly disabled: boolean;
  readonly onToggleReveal: () => void;
  readonly onCopy: () => void;
}) {
  const { field, revealed, value } = props;
  const gt = useGT();
  const multiline = revealed && value !== undefined && value.includes("\n");

  const actions = (
    <>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={
          revealed ? gt`Hide ${{ label: field.label }}` : gt`Show ${{ label: field.label }}`
        }
        aria-pressed={revealed}
        disabled={props.disabled}
        onClick={props.onToggleReveal}
      >
        {revealed ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
      </Button>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        aria-label={
          props.copied ? gt`Copied ${{ label: field.label }}` : gt`Copy ${{ label: field.label }}`
        }
        disabled={props.disabled}
        onClick={props.onCopy}
      >
        {props.copied ? (
          <>
            <CheckIcon aria-hidden className="size-3.5" />
            <span>
              <T>Copied</T>
            </span>
          </>
        ) : (
          <>
            <CopyIcon aria-hidden className="size-3.5" />
            <span>
              <T>Copy</T>
            </span>
          </>
        )}
      </Button>
    </>
  );

  const control = multiline ? (
    <div className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-input bg-background p-2">
      <pre className="max-h-48 overflow-auto font-mono text-xs whitespace-pre-wrap break-all select-all text-foreground">
        {value}
      </pre>
      <div className="flex items-center justify-end gap-1">{actions}</div>
    </div>
  ) : (
    <InputGroup>
      <InputGroupInput
        id={props.id}
        readOnly
        font="mono"
        type={revealed ? "text" : "password"}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        data-1p-ignore
        data-lpignore="true"
        data-bwignore
        className="[&_input::-ms-reveal]:hidden"
        value={revealed && value !== undefined ? value : SECRET_DELIVERY_MASK}
        aria-label={field.label}
      />
      <InputGroupAddon align="inline-end">{actions}</InputGroupAddon>
    </InputGroup>
  );

  if (!props.showLabel) return control;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label
        dir={field.labelDirection}
        htmlFor={props.id}
        className="px-1 text-xs font-medium wrap-anywhere text-muted-foreground"
      >
        {field.label}
      </label>
      {control}
    </div>
  );
}
