import {
  isSecretDeliveryGoneError,
  SECRET_DELIVERY_MASK,
  SECRET_DELIVERY_PRIVACY_LABEL,
  SECRET_DELIVERY_PRIVACY_NOTE,
  secretDeliveryDisplay,
  secretDeliveryFailureMessage,
  secretDeliveryFields,
  secretDeliveryReasonParts,
  secretDeliveryRemainingMs,
  type SecretDeliveryFieldDisplay,
  type SecretDeliveryItem,
} from "@t3tools/client-runtime/fork/secret-delivery";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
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
import { useEffect, useId, useRef, useState } from "react";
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

const MAX_TIMEOUT_MS = 2_147_483_647;
const COPIED_RESET_MS = 2_000;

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

export type SecretDeliveryReadAction = () => Promise<
  | {
      readonly _tag: "Success";
      readonly value: { readonly values: Readonly<Record<string, string>> };
    }
  | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> }
>;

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
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [serverExpired, setServerExpired] = useState(false);
  const display = serverExpired
    ? { kind: "expired" as const, label: "Expired" }
    : secretDeliveryDisplay(item, props.visibility, nowMs, props.canRead);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedule expiration timer against wall clock
  useEffect(() => {
    if (display.kind !== "active") return;
    const remaining = Math.max(0, secretDeliveryRemainingMs(item, Date.now()));
    const timer = window.setTimeout(
      () => setNowMs(Date.now()),
      Math.min(remaining, MAX_TIMEOUT_MS),
    );
    return () => window.clearTimeout(timer);
  }, [display.kind, item]);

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
      readSecret={props.readSecret}
      onExpired={() => setServerExpired(true)}
    />
  );
}

function ActiveSecretDeliveryCard(props: {
  readonly item: SecretDeliveryItem;
  readonly readSecret: SecretDeliveryReadAction;
  readonly onExpired: () => void;
}) {
  const { item } = props;
  const baseId = useId();
  const privacyId = `${baseId}-privacy`;

  const fields = secretDeliveryFields(item);
  const multiple = item.fields !== undefined;
  const reason = secretDeliveryReasonParts(item);
  const labelDirection = textDirection(item.label);

  const [values, setValues] = useState<Readonly<Record<string, string>> | null>(null);
  const [revealedKeys, setRevealedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clear copied timer on unmount
  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const loadValues = async (): Promise<Readonly<Record<string, string>> | null> => {
    if (values !== null) return values;
    setLoading(true);
    setError(null);
    const result = await props.readSecret();
    setLoading(false);
    if (result._tag === "Success") {
      setValues(result.value.values);
      return result.value.values;
    }
    if (!Cause.hasInterruptsOnly(result.cause)) {
      const failure = squashAtomCommandFailure(result);
      if (isSecretDeliveryGoneError(failure)) {
        setValues(null);
        setRevealedKeys(new Set());
        props.onExpired();
        return null;
      }
      setError(secretDeliveryFailureMessage(failure));
    }
    return null;
  };

  const toggleReveal = async (key: string) => {
    if (revealedKeys.has(key)) {
      setRevealedKeys((current) => {
        const next = new Set(current);
        next.delete(key);
        if (next.size === 0) setValues(null);
        return next;
      });
      return;
    }
    const loaded = await loadValues();
    if (loaded === null) return;
    setRevealedKeys((current) => new Set(current).add(key));
  };

  const copyField = async (key: string) => {
    const loaded = await loadValues();
    if (loaded === null) return;
    const secret = loaded[key];
    if (secret === undefined) {
      setError("This secret value is missing.");
      return;
    }
    try {
      const copied = await writeTextToClipboard(secret);
      if (!copied) {
        setError("Could not copy to clipboard.");
        return;
      }
      setCopiedKey(key);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current));
      }, COPIED_RESET_MS);
      if (revealedKeys.size === 0) {
        setValues(null);
      }
    } catch {
      setError("Could not copy to clipboard.");
    }
  };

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
          {SECRET_DELIVERY_PRIVACY_NOTE}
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
              <span className="truncate">{SECRET_DELIVERY_PRIVACY_LABEL}</span>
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
            <p className="text-xs text-muted-foreground">{SECRET_DELIVERY_PRIVACY_NOTE}</p>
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
              value={values?.[field.key]}
              revealed={revealedKeys.has(field.key)}
              copied={copiedKey === field.key}
              disabled={loading}
              onToggleReveal={() => void toggleReveal(field.key)}
              onCopy={() => void copyField(field.key)}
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
  const multiline = revealed && value !== undefined && value.includes("\n");

  const actions = (
    <>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={revealed ? `Hide ${field.label}` : `Show ${field.label}`}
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
        aria-label={props.copied ? `Copied ${field.label}` : `Copy ${field.label}`}
        disabled={props.disabled}
        onClick={props.onCopy}
      >
        {props.copied ? (
          <>
            <CheckIcon aria-hidden className="size-3.5" />
            <span>Copied</span>
          </>
        ) : (
          <>
            <CopyIcon aria-hidden className="size-3.5" />
            <span>Copy</span>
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
