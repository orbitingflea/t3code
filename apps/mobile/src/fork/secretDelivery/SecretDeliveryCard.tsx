import {
  createSecretDeliveryCardController,
  SECRET_DELIVERY_MASK,
  secretDeliveryCardErrorMessage,
  secretDeliveryDisplay,
  secretDeliveryFields,
  secretDeliveryLink,
  secretDeliveryPrivacyLabel,
  type SecretDeliveryCardController,
  type SecretDeliveryCardState,
  type SecretDeliveryCopyAction,
  type SecretDeliveryItem,
} from "@t3tools/client-runtime/fork/secret-delivery";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  POP_DIRECTIONAL_ISOLATE,
  textDirection,
  textDirectionIsolate,
  withTextDirectionMark,
} from "@t3tools/shared/textDirection";
import { useGT, useMessages } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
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

const copySecret: SecretDeliveryCopyAction = async (text) => {
  const value = typeof text === "string" ? text : await text;
  if (value === null) return false;
  return tryCopyTextWithHaptic(value, { target: "secret" });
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
  const messages = useMessages();
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const { controller, state } = useSecretDeliveryCard(
    item,
    props.visibility === "local" && canRead,
  );
  const display = secretDeliveryDisplay(item, props.visibility, canRead, state.expired, messages);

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
      state={state}
      controller={controller}
    />
  );
}

function ActiveSecretDeliveryCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretDeliveryItem;
  readonly iconColor: ColorValue;
  readonly state: SecretDeliveryCardState;
  readonly controller: SecretDeliveryCardController;
}) {
  const { item, state, controller } = props;
  const gt = useGT();
  const messages = useMessages();
  const readDelivered = useAtomCommand(serverEnvironment.readDeliveredSecret, {
    label: "read delivered secret",
    reportFailure: false,
    reportDefect: false,
  });
  const readSecret = () =>
    readDelivered({
      environmentId: props.environmentId,
      input: { threadId: item.threadId, turnItemId: item.id },
    });
  const fields = secretDeliveryFields(item);
  const multiple = item.fields !== undefined;
  const link = secretDeliveryLink(item);
  const error = state.error === null ? null : secretDeliveryCardErrorMessage(state.error, messages);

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
            label={gt`Open ${{ host: link.host }}`}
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
          const revealed = state.revealedKeys.has(field.key);
          const value = state.values?.[field.key];
          const copied = state.copiedKey === field.key;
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
                  label={revealed ? gt`Hide` : gt`Reveal`}
                  tone="secondary"
                  size="compact"
                  disabled={state.loading}
                  onPress={() => void controller.toggleReveal(field.key, readSecret)}
                />
                <Button
                  label={copied ? gt`Copied` : gt`Copy`}
                  tone="primary"
                  size="compact"
                  disabled={state.loading}
                  onPress={() => void controller.copyField(field.key, readSecret, copySecret)}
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
          {secretDeliveryPrivacyLabel(messages)}
        </Text>
      </View>
    </View>
  );
}
