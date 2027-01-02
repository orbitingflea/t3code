import {
  createSecretDeliveryCardController,
  SECRET_DELIVERY_MASK,
  secretDeliveryCardErrorMessage,
  secretDeliveryDisplay,
  secretDeliveryFields,
  secretDeliveryLink,
  secretDeliveryPrivacyLabel,
  secretDeliveryReasonLinks,
  type SecretDeliveryCardController,
  type SecretDeliveryCardState,
  type SecretDeliveryCopyAction,
  type SecretDeliveryItem,
} from "@t3tools/client-runtime/fork/secret-delivery";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  POP_DIRECTIONAL_ISOLATE,
  textDirectionIsolate,
  withTextDirectionMark,
} from "@t3tools/shared/textDirection";
import { msg } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";
import { Text, View } from "nitro-ui-renderer";

import {
  Card,
  CopyLinkMenu,
  RequestError,
  RequestOutcome,
  RequestTitle,
} from "../../features/thread/RequestCards.tsx";
import { useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";

const READ_OPTIONS = { reportFailure: false, reportDefect: false } as const;

const copySecret: SecretDeliveryCopyAction = async (text) => {
  const value = typeof text === "string" ? text : await text;
  if (value === null) return false;
  copyText(value);
  return true;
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
  const m = useMessages();
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const { controller, state } = useSecretDeliveryCard(
    item,
    props.visibility === "local" && canRead,
  );
  const display = secretDeliveryDisplay(item, props.visibility, canRead, state.expired, m);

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
      state={state}
      controller={controller}
    />
  );
}

function ActiveSecretDeliveryCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretDeliveryItem;
  readonly state: SecretDeliveryCardState;
  readonly controller: SecretDeliveryCardController;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { item, state, controller } = props;
  const fields = secretDeliveryFields(item);
  const multiple = item.fields !== undefined;
  const link = secretDeliveryLink(item);
  const { url } = item;
  const error = state.error === null ? null : secretDeliveryCardErrorMessage(state.error, m);

  const readSecret = () =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.readDeliveredSecret,
      {
        environmentId: props.environmentId,
        input: { threadId: item.threadId, turnItemId: item.id },
      },
      READ_OPTIONS,
    );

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
            label={m(msg`Open ${{ host: link.host }}`)}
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
          const revealed = state.revealedKeys.has(field.key);
          const value = state.values?.[field.key];
          const copied = state.copiedKey === field.key;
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
                  label={revealed ? m(msg("Hide")) : m(msg("Reveal"))}
                  tone="secondary"
                  compact
                  disabled={state.loading}
                  onPress={() => void controller.toggleReveal(field.key, readSecret)}
                />
                <Button
                  label={copied ? m(msg("Copied")) : m(msg("Copy"))}
                  tone="primary"
                  compact
                  disabled={state.loading}
                  onPress={() => void controller.copyField(field.key, readSecret, copySecret)}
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
          {secretDeliveryPrivacyLabel(m)}
        </Text>
      </View>
    </Card>
  );
}
