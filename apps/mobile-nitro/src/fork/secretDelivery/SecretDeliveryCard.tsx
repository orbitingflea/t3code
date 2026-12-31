import {
  isSecretDeliveryGoneError,
  SECRET_DELIVERY_MASK,
  SECRET_DELIVERY_PRIVACY_LABEL,
  secretDeliveryDisplay,
  secretDeliveryFailureMessage,
  secretDeliveryFields,
  secretDeliveryLink,
  secretDeliveryReasonLinks,
  secretDeliveryRemainingMs,
  type SecretDeliveryItem,
} from "@t3tools/client-runtime/fork/secret-delivery";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  POP_DIRECTIONAL_ISOLATE,
  textDirectionIsolate,
  withTextDirectionMark,
} from "@t3tools/shared/textDirection";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import {
  Card,
  CopyLinkMenu,
  RequestError,
  RequestOutcome,
  RequestTitle,
} from "../../features/thread/RequestCards.tsx";
import { copyText, openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";

const READ_OPTIONS = { reportFailure: false, reportDefect: false } as const;
const MAX_TIMEOUT_MS = 2_147_483_647;
const COPIED_RESET_MS = 2_000;

export function SecretDeliveryCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const { item, visibility } = props.projectedItem;
  if (item.type !== "secret_delivery") return null;
  return (
    <SecretDeliveryCardBody
      environmentId={props.environmentId}
      item={item}
      visibility={visibility}
    />
  );
}

function SecretDeliveryCardBody(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretDeliveryItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [serverExpired, setServerExpired] = useState(false);
  const display = serverExpired
    ? { kind: "expired" as const, label: "Expired" }
    : secretDeliveryDisplay(item, props.visibility, nowMs, canRead);

  useEffect(() => {
    if (display.kind !== "active") return;
    const remaining = Math.max(0, secretDeliveryRemainingMs(item, Date.now()));
    const timer = setTimeout(() => setNowMs(Date.now()), Math.min(remaining, MAX_TIMEOUT_MS));
    return () => clearTimeout(timer);
  }, [display.kind, item]);

  if (display.kind !== "active") {
    return (
      <RequestOutcome
        icon="lock"
        label={`${textDirectionIsolate(item.label)}${item.label}${POP_DIRECTIONAL_ISOLATE} · ${display.label}`}
      />
    );
  }

  return (
    <ActiveSecretDeliveryCard
      environmentId={props.environmentId}
      item={item}
      onExpired={() => setServerExpired(true)}
    />
  );
}

function ActiveSecretDeliveryCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretDeliveryItem;
  readonly onExpired: () => void;
}) {
  const theme = useTheme();
  const { item } = props;
  const fields = secretDeliveryFields(item);
  const multiple = item.fields !== undefined;
  const link = secretDeliveryLink(item);
  const { url } = item;

  const [values, setValues] = useState<Readonly<Record<string, string>> | null>(null);
  const [revealedKeys, setRevealedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const loadValues = async (): Promise<Readonly<Record<string, string>> | null> => {
    if (values !== null) return values;
    setLoading(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.readDeliveredSecret,
      {
        environmentId: props.environmentId,
        input: { threadId: item.threadId, turnItemId: item.id },
      },
      READ_OPTIONS,
    );
    setLoading(false);
    if (result._tag === "Success") {
      setValues(result.value.values);
      return result.value.values;
    }
    if (!isAtomCommandInterrupted(result)) {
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
    copyText(secret);
    setCopiedKey(key);
    if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
    }, COPIED_RESET_MS);
    if (revealedKeys.size === 0) setValues(null);
  };

  return (
    <Card>
      <RequestTitle
        title={item.label}
        detail={item.reason}
        detailLinks={
          item.reason.includes("://") ? () => secretDeliveryReasonLinks(item.reason) : undefined
        }
        singleLine
      />
      {link !== null ? (
        <View layout={{ gap: 6 }}>
          <Button
            label={`Open ${link.host}`}
            tone="secondary"
            fullWidth
            onPress={() => openUrl(link.href)}
          />
          {url !== undefined ? (
            <CopyLinkMenu links={() => [url]}>
              <Text fontSize={12} color={theme.muted}>
                {url}
              </Text>
            </CopyLinkMenu>
          ) : null}
        </View>
      ) : null}
      <View layout={{ gap: 10 }}>
        {fields.map((field) => {
          const revealed = revealedKeys.has(field.key);
          const value = values?.[field.key];
          const copied = copiedKey === field.key;
          return (
            <View key={field.key} layout={{ gap: 6 }}>
              {multiple ? (
                <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                  {withTextDirectionMark(field.label, field.labelDirection)}
                </Text>
              ) : null}
              <View
                layout={{ padding: 12, borderWidth: 1 }}
                style={{
                  background: theme.card,
                  borderColor: theme.border,
                  cornerRadius: 12,
                }}
              >
                <Text fontSize={13} color={theme.foreground}>
                  {revealed && value !== undefined ? value : SECRET_DELIVERY_MASK}
                </Text>
              </View>
              <View layout={{ flexDirection: "row", gap: 8 }}>
                <Button
                  label={revealed ? "Hide" : "Reveal"}
                  tone="secondary"
                  compact
                  disabled={loading}
                  onPress={() => void toggleReveal(field.key)}
                />
                <Button
                  label={copied ? "Copied" : "Copy"}
                  tone="primary"
                  compact
                  disabled={loading}
                  onPress={() => void copyField(field.key)}
                />
              </View>
            </View>
          );
        })}
      </View>
      <RequestError message={error} />
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="checkmark.shield" size={13} color={theme.iconSubtle} />
        <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
          {SECRET_DELIVERY_PRIVACY_LABEL}
        </Text>
      </View>
    </Card>
  );
}
