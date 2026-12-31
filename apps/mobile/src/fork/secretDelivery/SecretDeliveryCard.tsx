import {
  isSecretDeliveryGoneError,
  SECRET_DELIVERY_MASK,
  SECRET_DELIVERY_PRIVACY_LABEL,
  secretDeliveryDisplay,
  secretDeliveryFailureMessage,
  secretDeliveryFields,
  secretDeliveryLink,
  secretDeliveryRemainingMs,
  type SecretDeliveryItem,
} from "@t3tools/client-runtime/fork/secret-delivery";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  POP_DIRECTIONAL_ISOLATE,
  textDirection,
  textDirectionIsolate,
  withTextDirectionMark,
} from "@t3tools/shared/textDirection";
import { useEffect, useRef, useState } from "react";
import { View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };
const PRIVATE_SYMBOL: AppSymbolName = { ios: "checkmark.shield", android: "lock" };
const MAX_TIMEOUT_MS = 2_147_483_647;
const COPIED_RESET_MS = 2_000;

export function SecretDeliveryCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const { item, visibility } = props.projectedItem;
  if (item.type !== "secret_delivery") return null;
  return (
    <SecretDeliveryCardBody
      environmentId={props.environmentId}
      item={item}
      visibility={visibility}
      iconColor={props.iconColor}
    />
  );
}

function SecretDeliveryCardBody(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretDeliveryItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly iconColor: ColorValue;
}) {
  const { item } = props;
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [serverExpired, setServerExpired] = useState(false);
  const display = serverExpired
    ? { kind: "expired" as const, label: "Expired" }
    : secretDeliveryDisplay(item, props.visibility, nowMs, canRead);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedule expiration timer against wall clock
  useEffect(() => {
    if (display.kind !== "active") return;
    const remaining = Math.max(0, secretDeliveryRemainingMs(item, Date.now()));
    const timer = setTimeout(() => setNowMs(Date.now()), Math.min(remaining, MAX_TIMEOUT_MS));
    return () => clearTimeout(timer);
  }, [display.kind, item]);

  if (display.kind !== "active") {
    return (
      <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
        <SymbolView name={LOCK_SYMBOL} size={13} tintColor={props.iconColor} type="monochrome" />
        <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
          {`${textDirectionIsolate(item.label)}${item.label}${POP_DIRECTIONAL_ISOLATE} · ${display.label}`}
        </Text>
      </View>
    );
  }

  return (
    <ActiveSecretDeliveryCard
      environmentId={props.environmentId}
      item={item}
      iconColor={props.iconColor}
      onExpired={() => setServerExpired(true)}
    />
  );
}

function ActiveSecretDeliveryCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretDeliveryItem;
  readonly iconColor: ColorValue;
  readonly onExpired: () => void;
}) {
  const { item } = props;
  const readDelivered = useAtomCommand(serverEnvironment.readDeliveredSecret, {
    label: "read delivered secret",
    reportFailure: false,
    reportDefect: false,
  });
  const fields = secretDeliveryFields(item);
  const multiple = item.fields !== undefined;
  const link = secretDeliveryLink(item);

  const [values, setValues] = useState<Readonly<Record<string, string>> | null>(null);
  const [revealedKeys, setRevealedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clear copied timer on unmount
  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const loadValues = async (): Promise<Readonly<Record<string, string>> | null> => {
    if (values !== null) return values;
    setLoading(true);
    setError(null);
    const result = await readDelivered({
      environmentId: props.environmentId,
      input: { threadId: item.threadId, turnItemId: item.id },
    });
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
    const copied = await tryCopyTextWithHaptic(secret, { target: "secret" });
    if (!copied) {
      setError("Could not copy to clipboard.");
      return;
    }
    setCopiedKey(key);
    if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
    }, COPIED_RESET_MS);
    if (revealedKeys.size === 0) setValues(null);
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text
          className="font-t3-bold text-base text-foreground"
          numberOfLines={1}
          style={{ writingDirection: textDirection(item.label) }}
        >
          {withTextDirectionMark(item.label)}
        </Text>
        {item.reason.trim() ? (
          <Text
            className="font-sans text-sm leading-5 text-foreground-muted"
            selectable
            style={{ writingDirection: textDirection(item.reason) }}
          >
            {withTextDirectionMark(item.reason)}
          </Text>
        ) : null}
      </View>
      {link !== null ? (
        <View className="gap-1.5">
          <Button
            label={`Open ${link.host}`}
            tone="secondary"
            fullWidth
            onPress={() => void tryOpenExternalUrl(link.href, "external-link")}
          />
          {item.url !== undefined ? (
            <Text selectable className="font-mono text-xs text-foreground-muted">
              {item.url}
            </Text>
          ) : null}
        </View>
      ) : null}
      <View className="gap-2.5">
        {fields.map((field) => {
          const revealed = revealedKeys.has(field.key);
          const value = values?.[field.key];
          const copied = copiedKey === field.key;
          return (
            <View key={field.key} className="gap-1.5">
              {multiple ? (
                <Text
                  className="font-sans text-xs font-medium text-foreground-muted"
                  style={{ writingDirection: field.labelDirection }}
                >
                  {withTextDirectionMark(field.label, field.labelDirection)}
                </Text>
              ) : null}
              <View className="rounded-xl border border-border bg-card px-3 py-2.5">
                <Text selectable={revealed} className="font-mono text-sm text-foreground">
                  {revealed && value !== undefined ? value : SECRET_DELIVERY_MASK}
                </Text>
              </View>
              <View className="flex-row gap-2">
                <Button
                  label={revealed ? "Hide" : "Reveal"}
                  tone="secondary"
                  size="compact"
                  disabled={loading}
                  onPress={() => void toggleReveal(field.key)}
                />
                <Button
                  label={copied ? "Copied" : "Copy"}
                  tone="primary"
                  size="compact"
                  disabled={loading}
                  onPress={() => void copyField(field.key)}
                />
              </View>
            </View>
          );
        })}
      </View>
      {error !== null ? <Text className="font-sans text-xs text-danger">{error}</Text> : null}
      <View className="flex-row items-center gap-1.5">
        <SymbolView name={PRIVATE_SYMBOL} size={13} tintColor={props.iconColor} type="monochrome" />
        <Text className="font-sans text-xs text-foreground-muted">
          {SECRET_DELIVERY_PRIVACY_LABEL}
        </Text>
      </View>
    </View>
  );
}
