import {
  createSecretDeliveryController,
  SECRET_DELIVERY_MASK,
  secretDeliveryDisplay,
  secretDeliveryErrorMessage,
  secretDeliveryExpiredDisplay,
  secretDeliveryFields,
  secretDeliveryLink,
  secretDeliveryPrivacyLabel,
  secretDeliveryReasonLinks,
  type SecretDeliveryCopyResult,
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
import { useEffect, useState, useSyncExternalStore } from "react";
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

async function copySecretOnNitro(
  resolveValue: () => string | null | Promise<string | null>,
): Promise<SecretDeliveryCopyResult> {
  const secret = await resolveValue();
  if (secret === null) return "aborted";
  try {
    copyText(secret);
    return "copied";
  } catch {
    return "failed";
  }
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
  const theme = useTheme();
  const m = useMessages();
  const { item } = props;
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);

  const [controller] = useState(() =>
    createSecretDeliveryController({
      item,
      visibility: props.visibility,
      canRead,
      readSecret: () =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.readDeliveredSecret,
          {
            environmentId: props.environmentId,
            input: { threadId: item.threadId, turnItemId: item.id },
          },
          READ_OPTIONS,
        ),
      copyToClipboard: copySecretOnNitro,
    }),
  );
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  useEffect(() => {
    controller.sync({
      item,
      visibility: props.visibility,
      canRead,
      readSecret: () =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.readDeliveredSecret,
          {
            environmentId: props.environmentId,
            input: { threadId: item.threadId, turnItemId: item.id },
          },
          READ_OPTIONS,
        ),
      copyToClipboard: copySecretOnNitro,
    });
  }, [controller, item, props.visibility, canRead, props.environmentId]);

  const display = state.serverExpired
    ? secretDeliveryExpiredDisplay(m)
    : secretDeliveryDisplay(item, props.visibility, state.nowMs, canRead, m);

  if (display.kind !== "active") {
    return (
      <RequestOutcome
        icon="lock"
        label={`${textDirectionIsolate(item.label)}${item.label}${POP_DIRECTIONAL_ISOLATE} · ${display.label}`}
      />
    );
  }

  const fields = secretDeliveryFields(item);
  const multiple = item.fields !== undefined;
  const link = secretDeliveryLink(item);
  const { url } = item;
  const error = secretDeliveryErrorMessage(state.error, m);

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
                  onPress={() => void controller.toggleReveal(field.key)}
                />
                <Button
                  label={copied ? m(msg("Copied")) : m(msg("Copy"))}
                  tone="primary"
                  compact
                  disabled={state.loading}
                  onPress={() => void controller.copyField(field.key)}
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
