import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { textDirection, type TextDirection } from "@t3tools/shared/textDirection";

import { errorDisplayMessage } from "../errors/translatable.ts";
import {
  secretRequestLink,
  secretRequestReasonLinks,
  secretRequestReasonParts,
} from "../secretRequest.ts";

export type SecretDeliveryItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "secret_delivery" }
>;

export const SECRET_DELIVERY_PRIVACY_LABEL = "Available for 24h";
export const SECRET_DELIVERY_PRIVACY_NOTE =
  "Kept out of chat and model context. Available to view or copy for 24 hours.";
export const SECRET_DELIVERY_MASK = "••••••••••••";

export interface SecretDeliveryFieldDisplay {
  readonly key: string;
  readonly label: string;
  readonly labelDirection: TextDirection | undefined;
}

export function secretDeliveryFields(
  item: Pick<SecretDeliveryItem, "label" | "fields">,
): ReadonlyArray<SecretDeliveryFieldDisplay> {
  if (item.fields === undefined) {
    return [
      {
        key: "",
        label: item.label,
        labelDirection: textDirection(item.label),
      },
    ];
  }
  return item.fields.map((field, index) => ({
    key: String(index),
    label: field.label,
    labelDirection: textDirection(field.label),
  }));
}

export type SecretDeliveryDisplay =
  | { readonly kind: "active"; readonly expiresAtMs: number }
  | { readonly kind: "expired"; readonly label: string }
  | { readonly kind: "unavailable"; readonly label: string };

export function secretDeliveryRemainingMs(
  item: Pick<SecretDeliveryItem, "expiresAt">,
  nowMs: number,
): number {
  const expiresAtMs = Date.parse(item.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return 0;
  return Math.max(0, expiresAtMs - nowMs);
}

export function secretDeliveryDisplay(
  item: Pick<SecretDeliveryItem, "expiresAt">,
  visibility: "local" | "inherited" | "synthetic",
  nowMs: number,
  canRead: boolean,
): SecretDeliveryDisplay {
  const expiresAtMs = Date.parse(item.expiresAt);
  if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) {
    return { kind: "expired", label: "Expired" };
  }
  if (visibility !== "local") {
    return { kind: "unavailable", label: "Available in the original thread" };
  }
  if (!canRead) {
    return { kind: "unavailable", label: "Private secret" };
  }
  return { kind: "active", expiresAtMs };
}

export function secretDeliveryLink(item: Pick<SecretDeliveryItem, "url" | "reason">) {
  return secretRequestLink(item);
}

export function secretDeliveryReasonLinks(reason: string): ReadonlyArray<string> {
  return secretRequestReasonLinks(reason);
}

export function secretDeliveryReasonParts(item: Pick<SecretDeliveryItem, "url" | "reason">) {
  return secretRequestReasonParts(item);
}

export function secretDeliveryErrorReason(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("_tag" in error && error._tag === "SecretDeliveryError" && "reason" in error) {
    return typeof error.reason === "string" ? error.reason : undefined;
  }
  return undefined;
}

export function isSecretDeliveryGoneError(error: unknown): boolean {
  const reason = secretDeliveryErrorReason(error);
  return reason === "expired" || reason === "not_found";
}

export function secretDeliveryFailureMessage(error: unknown): string {
  const reason = secretDeliveryErrorReason(error);
  if (reason === "expired") return "This secret has expired.";
  if (reason === "not_found") return "This secret is no longer available.";
  return errorDisplayMessage(error) || "Could not read this secret.";
}
