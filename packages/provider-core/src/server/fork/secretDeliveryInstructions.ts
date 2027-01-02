import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";

export const SECRET_DELIVERY_ENABLED_LINE =
  "- A secret you generated for the user: write it to a local file without printing it and call `deliver_secret`, never paste it in chat.";

export const SECRET_DELIVERY_DISABLED_LINE =
  "- A secret you generated for the user: never paste it in chat (`deliver_secret` is only available in full-access default mode).";

export const secretDeliveryLine = (enabled: boolean): string =>
  enabled ? SECRET_DELIVERY_ENABLED_LINE : SECRET_DELIVERY_DISABLED_LINE;

export function canDeliverSecrets(policy?: {
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly maxRuntimeMode?: RuntimeMode | undefined;
}): boolean {
  return (
    policy?.runtimeMode === "full-access" &&
    policy.interactionMode === "default" &&
    (policy.maxRuntimeMode === undefined || policy.maxRuntimeMode === "full-access")
  );
}

const UPSTREAM_REQUEST_SECRET_LINE = /^- A login, token, PIN, pairing code or sudo password.*$/m;

export const withSecretDelivery = (
  sections: ReadonlyArray<string>,
  enabled = true,
): ReadonlyArray<string> =>
  sections.map((section) =>
    section.replace(
      UPSTREAM_REQUEST_SECRET_LINE,
      (line) => `${line}\n${secretDeliveryLine(enabled)}`,
    ),
  );
