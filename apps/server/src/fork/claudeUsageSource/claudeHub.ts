import {
  type ServerProviderUsageLimits,
  UsageLimitSourceError,
} from "@t3tools/contracts/providerUsageLimits";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  CLAIM_OUTCOMES,
  ClaimResponse,
  ClaudeResetCreditError,
  GRANT_ID,
  PROGRAM,
  REQUEST_ID,
  claudeResetCreditsToContract,
} from "../../provider/claudeResetCredits.ts";
import type { CliproxyHub } from "../../usage/cliproxyApi.ts";
import { usageReadAt, withAccountReadAt } from "../usageReadAt/usageReadAt.ts";

type HubAccount = {
  readonly auth_index: string;
  readonly provider: string;
  readonly email?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly organization_uuid?: string | undefined;
};

type ClaudeLogin = {
  readonly email: string | undefined;
  readonly organizationId: string | undefined;
};

const ClaudeResetCredits = Schema.Struct({
  cedar_ember: Schema.optional(Schema.NullOr(Schema.Unknown)),
});
const ApiResponse = Schema.Struct({ status_code: Schema.Number, body: Schema.String });

const decodeClaudeResetCredits = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ClaudeResetCredits),
);
const decodeApiResponse = Schema.decodeUnknownEffect(ApiResponse);
const decodeClaimResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaimResponse));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isUsageLimitSourceError = Schema.is(UsageLimitSourceError);

const CLAUDE_API = "https://api.anthropic.com/api";
export const CLAUDE_USAGE_URL = `${CLAUDE_API}/oauth/usage?cedar_ember=1`;

const REDEEM_URL = /\/(?:consume|reset_rate_limits)$/;

/** A redeem waits on the hub's own call to the provider, which can take longer than a read. */
export const managementTimeout = (body: unknown) =>
  typeof body === "object" &&
  body !== null &&
  "url" in body &&
  typeof body.url === "string" &&
  REDEEM_URL.test(body.url)
    ? "30 seconds"
    : "15 seconds";

const resetCredits = Effect.fn("ClaudeHub.resetCredits")(function* (
  usage: typeof ClaudeResetCredits.Type,
) {
  return claudeResetCreditsToContract(
    usage.cedar_ember,
    DateTime.toEpochMillis(yield* DateTime.now),
  );
});

/** Adds reset credits and the reading's time from a usage answer to a hub account read from it. */
export const withClaudeUsageAnswer = Effect.fn("ClaudeHub.withUsageAnswer")(function* <
  A extends { readonly usageLimits: ServerProviderUsageLimits },
>(body: string, account: A) {
  const credits = yield* resetCredits(yield* decodeClaudeResetCredits(body));
  return withAccountReadAt(
    body,
    credits
      ? { ...account, usageLimits: { ...account.usageLimits, resetCredits: credits } }
      : account,
  );
});

type ClaudeUsageLimit = {
  readonly kind: string;
  readonly percent?: number | null | undefined;
  readonly resets_at?: string | null | undefined;
  readonly scope?:
    | {
        readonly model?: { readonly display_name: string } | null | undefined;
      }
    | null
    | undefined;
};

type ClaudeUsageShape<FiveHour, SevenDay, ExtraUsage> = {
  readonly five_hour?: FiveHour | null | undefined;
  readonly seven_day?: SevenDay | null | undefined;
  readonly spend?: unknown;
  readonly extra_usage?: ExtraUsage | null | undefined;
  readonly limits?: ReadonlyArray<ClaudeUsageLimit> | undefined;
};

const toClaudeRateLimits = <FiveHour, SevenDay, ExtraUsage>(
  usage: ClaudeUsageShape<FiveHour, SevenDay, ExtraUsage>,
) => ({
  five_hour: usage.five_hour ?? null,
  seven_day: usage.seven_day ?? null,
  model_scoped: (usage.limits ?? []).flatMap((limit) =>
    limit.kind === "weekly_scoped" && limit.scope?.model && typeof limit.percent === "number"
      ? [
          {
            display_name: limit.scope.model.display_name,
            utilization: limit.percent,
            resets_at: limit.resets_at ?? null,
          },
        ]
      : [],
  ),
  spend: usage.spend,
  extra_usage: usage.extra_usage ?? null,
});

type ClaudeHubRoutes = {
  readonly apiCall: string;
  readonly clearCooldown: string;
};

type RoutedCliproxyHub = CliproxyHub & { readonly routes?: ClaudeHubRoutes | undefined };

const DEFAULT_CLAUDE_HUB_ROUTES: ClaudeHubRoutes = {
  apiCall: "v0/management/api-call",
  clearCooldown: "v0/management/reset-quota",
};

/** Claude reads and reset claims through a CLIProxyAPI hub's management API. */
export const makeClaudeHub = Effect.fn("makeClaudeHub")(function* <
  H extends RoutedCliproxyHub,
  A extends HubAccount,
  FiveHour,
  SevenDay,
  ExtraUsage,
>(
  management: (
    hub: CliproxyHub,
    path: string,
    body?: unknown,
  ) => Effect.Effect<unknown, UsageLimitSourceError>,
  authFiles: (
    hub: CliproxyHub,
  ) => Effect.Effect<
    { readonly hub: H; readonly files: ReadonlyArray<A> },
    UsageLimitSourceError | Schema.SchemaError
  >,
  decodeUsage: (
    body: string,
  ) => Effect.Effect<ClaudeUsageShape<FiveHour, SevenDay, ExtraUsage>, Schema.SchemaError>,
) {
  const random = yield* SecureRandom.SecureRandom;

  const apiCall = Effect.fn("ClaudeHub.apiCall")(function* (
    hub: RoutedCliproxyHub,
    account: HubAccount,
    url: string,
    data?: unknown,
  ) {
    const raw = yield* management(hub, hub.routes?.apiCall ?? DEFAULT_CLAUDE_HUB_ROUTES.apiCall, {
      auth_index: account.auth_index,
      method: data === undefined ? "GET" : "POST",
      url,
      header: {
        Authorization: "Bearer $TOKEN$",
        "anthropic-beta": "oauth-2025-04-20",
        ...(data === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(data === undefined ? {} : { data: yield* encodeJson(data) }),
    });
    return yield* decodeApiResponse(raw);
  });

  /** Usage in the Claude SDK's get_usage shape, plus reset credits. */
  const usage = Effect.fn("ClaudeHub.usage")(
    function* (hub: RoutedCliproxyHub, account: HubAccount) {
      const response = yield* apiCall(hub, account, CLAUDE_USAGE_URL);
      if (response.status_code < 200 || response.status_code >= 300) {
        return yield* new UsageLimitSourceError({
          detail: `The provider refused the hub request (HTTP ${response.status_code}).`,
        });
      }
      const [usagePayload, creditsPayload] = yield* Effect.all([
        decodeUsage(response.body),
        decodeClaudeResetCredits(response.body),
      ]);
      return {
        response: {
          rate_limits_available: true,
          rate_limits: toClaudeRateLimits(usagePayload),
        },
        resetCredits: yield* resetCredits(creditsPayload),
        readAt: usageReadAt(response.body),
      };
    },
    Effect.mapError((error) =>
      isUsageLimitSourceError(error)
        ? error
        : new UsageLimitSourceError({ detail: "The hub returned an unexpected usage response." }),
    ),
  );

  const claim = Effect.fn("ClaudeHub.claim")(function* (
    hub: RoutedCliproxyHub,
    account: HubAccount,
    grantId: string,
    requestId: string,
  ) {
    if (!GRANT_ID.test(grantId) || !REQUEST_ID.test(requestId)) {
      return yield* new ClaudeResetCreditError({ reason: "malformedCredit" });
    }
    const organization = account.organization_uuid?.trim();
    if (!organization) {
      return yield* new UsageLimitSourceError({
        detail: "The hub does not know this Claude account's organization.",
      });
    }
    const response = yield* apiCall(
      hub,
      account,
      `${CLAUDE_API}/organizations/${encodeURIComponent(organization)}/reset_rate_limits`,
      { program: PROGRAM, grant_id: grantId, request_id: requestId },
    );
    if (response.status_code === 429) {
      return yield* new ClaudeResetCreditError({ reason: "rateLimited" });
    }
    if (response.status_code === 401 || response.status_code === 403) {
      return yield* new ClaudeResetCreditError({ reason: "signedOut" });
    }
    if (response.status_code < 200 || response.status_code >= 300) {
      return yield* new ClaudeResetCreditError({ reason: "requestFailed" });
    }
    const body = yield* decodeClaimResponse(response.body).pipe(
      Effect.mapError((cause) => new ClaudeResetCreditError({ reason: "requestFailed", cause })),
    );
    if (body.result === "cooldown") {
      return yield* new ClaudeResetCreditError({ reason: "coolingDown" });
    }
    // Unknown outcomes retain the request ID so retries address the same claim.
    if (body.result === "unavailable") {
      return yield* new ClaudeResetCreditError({ reason: "unconfirmed" });
    }
    return CLAIM_OUTCOMES[body.result];
  });

  const clearCooldown = (hub: RoutedCliproxyHub, account: HubAccount) =>
    management(hub, hub.routes?.clearCooldown ?? DEFAULT_CLAUDE_HUB_ROUTES.clearCooldown, {
      auth_index: account.auth_index,
    });

  /**
   * The account for a directly signed-in Claude login, taken from the first source that
   * lists exactly one match.
   * A source that cannot list its accounts fails the lookup; it never counts as no match.
   * Each hub is read only when its turn comes, so a later hub cannot fail an earlier match.
   */
  const findLogin = Effect.fn("ClaudeHub.findLogin")(function* (
    hubs: ReadonlyArray<Effect.Effect<CliproxyHub, UsageLimitSourceError>>,
    login: ClaudeLogin,
  ) {
    const { email, organizationId } = login;
    if (!email || !organizationId) return undefined;
    for (const readHub of hubs) {
      const hub = yield* readHub;
      const { hub: connectedHub, files: accounts } = yield* authFiles(hub).pipe(
        Effect.mapError((error) =>
          isUsageLimitSourceError(error)
            ? error
            : new UsageLimitSourceError({ detail: "The hub could not list accounts." }),
        ),
      );
      const matches = accounts.filter(
        (account) =>
          account.provider === "claude" &&
          !account.disabled &&
          account.email?.toLowerCase() === email.toLowerCase() &&
          account.organization_uuid === organizationId,
      );
      if (matches.length === 1) return { hub: connectedHub, account: matches[0]! };
    }
    return undefined;
  });

  // Claim errors stay typed so the caller's coordinator keeps the request id for retries.
  const claimLogin = Effect.fn("ClaudeHub.claimLogin")(function* (
    hub: RoutedCliproxyHub,
    account: HubAccount,
    grantId: string,
    requestId: string,
  ) {
    const outcome = yield* claim(hub, account, grantId, requestId);
    if (outcome === "reset" || outcome === "alreadyRedeemed") {
      yield* clearCooldown(hub, account).pipe(Effect.ignore);
    }
    return outcome;
  });

  /** Redeems a reset on a Claude account the hub lists. */
  const consume = Effect.fn("ClaudeHub.consume")(function* (
    hub: RoutedCliproxyHub,
    account: HubAccount,
    grantId: string,
  ) {
    if (account.disabled) {
      return yield* new UsageLimitSourceError({
        detail: "The hub account is missing or disabled.",
      });
    }
    // A Claude grant can hold several resets, so each claim needs its own request id.
    const outcome = yield* claim(hub, account, grantId, yield* random.uuidV4()).pipe(
      Effect.catchTags({
        ClaudeResetCreditError: (error) =>
          Effect.fail(new UsageLimitSourceError({ detail: error.message })),
      }),
    );
    if (outcome !== "reset" && outcome !== "alreadyRedeemed") return { outcome };
    const cleared = yield* clearCooldown(hub, account).pipe(Effect.result);
    return {
      outcome,
      ...(cleared._tag === "Failure"
        ? {
            warning:
              "Credit redeemed, but the hub cooldown could not be cleared. Routing may resume after its cooldown expires.",
          }
        : {}),
    } as const;
  });

  return { usage, findLogin, claimLogin, consume };
});
