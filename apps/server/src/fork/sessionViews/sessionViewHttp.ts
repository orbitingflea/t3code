import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import { SessionViewMode } from "@t3tools/contracts/fork/sessionViews";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import * as OrchestratorHandlers from "../../mcp/toolkits/orchestrator/handlers.ts";
import { requestUrl } from "../../requestUrl.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { withAuthenticatedRawRoute } from "../authenticatedRoute.ts";
import { readSessionView, type SessionViewReadRequest } from "./sessionViewReader.ts";

export const SESSION_VIEW_HTTP_PATH = "/api/fork/session-view" as const;

const SESSION_VIEW_MAX_LIMIT = 100;
const SESSION_VIEW_MAX_RESPONSE_BYTES = 1_048_576;
const sessionViewReads = Semaphore.makeUnsafe(2);
const isSessionViewMode = Schema.is(SessionViewMode);
const decodeThreadReadResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadReadResult);

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const parseIntParam = (params: URLSearchParams, key: string, min: number, max?: number) => {
  const raw = params.get(key);
  if (raw === null) return Effect.undefined;
  const value = /^-?\d+$/.test(raw) ? Number(raw) : Number.NaN;
  const bound = max === undefined ? `>= ${min}` : `between ${min} and ${max}`;
  return Number.isSafeInteger(value) && value >= min && (max === undefined || value <= max)
    ? Effect.succeed(value)
    : Effect.fail(invalidRequest(`${key} must be an integer ${bound}.`));
};

const parseNonEmptyParam = (params: URLSearchParams, key: string) => {
  const raw = params.get(key);
  if (raw === null) return Effect.undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0
    ? Effect.succeed(trimmed)
    : Effect.fail(invalidRequest(`${key} must be non-empty.`));
};

const parseSessionViewQuery = Effect.fnUntraced(function* (params: URLSearchParams) {
  const rawThreadId = params.get("threadId")?.trim();
  if (!rawThreadId) return yield* invalidRequest("threadId is required.");

  const rawView = params.get("view");
  if (rawView !== null && !isSessionViewMode(rawView)) {
    return yield* invalidRequest("view must be messages, trace, or activity.");
  }

  if (params.has("all")) {
    return yield* invalidRequest("all is not supported; paginate with afterPosition and limit.");
  }

  const afterPosition = yield* parseIntParam(params, "afterPosition", -1);
  const limit = yield* parseIntParam(params, "limit", 1, SESSION_VIEW_MAX_LIMIT);
  const messagesLimit = yield* parseIntParam(params, "messages", 0, SESSION_VIEW_MAX_LIMIT);
  const itemId = yield* parseNonEmptyParam(params, "itemId");
  const runId = yield* parseNonEmptyParam(params, "runId");
  const environmentId = yield* parseNonEmptyParam(params, "environmentId");

  if (
    itemId !== undefined &&
    (afterPosition !== undefined ||
      limit !== undefined ||
      messagesLimit !== undefined ||
      runId !== undefined)
  ) {
    return yield* invalidRequest(
      "itemId cannot be combined with afterPosition, limit, messages, or runId.",
    );
  }
  if ((afterPosition !== undefined) !== (limit !== undefined)) {
    return yield* invalidRequest("afterPosition and limit must be provided together.");
  }
  if (afterPosition !== undefined && messagesLimit !== undefined) {
    return yield* invalidRequest("messages cannot be combined with afterPosition or limit.");
  }

  return {
    threadId: ThreadId.make(rawThreadId),
    runId: runId === undefined ? undefined : RunId.make(runId),
    view: rawView ?? undefined,
    afterPosition,
    limit,
    itemId: itemId === undefined ? undefined : TurnItemId.make(itemId),
    environmentId: environmentId === undefined ? undefined : EnvironmentId.make(environmentId),
    messagesLimit,
  } satisfies SessionViewReadRequest;
});

const FAILURE_STATUS: Partial<Record<OrchestratorMcpFailure["code"], number>> = {
  thread_not_found: 404,
  run_not_found: 404,
  invalid_request: 400,
  capability_denied: 403,
};

export const layerRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const environmentId = yield* environment.getEnvironmentId;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const linkedEnvironments =
      managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments") === undefined;
    const orchestratorMcp = yield* OrchestratorMcpService.OrchestratorMcpService;
    const readThread = yield* OrchestratorHandlers.makeSessionViewThreadReadHandler;

    return HttpRouter.add(
      "GET",
      SESSION_VIEW_HTTP_PATH,
      withAuthenticatedRawRoute(AuthOrchestrationReadScope, (session) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const url = requestUrl(request);
          if (Option.isNone(url)) return yield* invalidRequest("Invalid request URL.");
          const query = yield* parseSessionViewQuery(url.value.searchParams);
          const threadGroups = yield* serverSettings.getSettings.pipe(
            Effect.map((settings) => settings.threadGroupsEnabled),
            Effect.orElseSucceed(() => false),
          );
          const scope: McpInvocationContext.McpInvocationScope = {
            environmentId,
            requestNamespace: `session-view:${session.sessionId}`,
            thread: undefined,
            client: { sessionId: session.sessionId, label: session.subject, access: "read-only" },
            capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
            issuedAt: yield* Clock.currentTimeMillis,
            linkedEnvironments,
            threadGroups,
          };
          const output = yield* sessionViewReads.withPermits(1)(
            readSessionView(
              (input) =>
                readThread(input).pipe(
                  Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                  Effect.provideService(
                    OrchestratorMcpService.OrchestratorMcpService,
                    orchestratorMcp,
                  ),
                  Effect.flatMap((page) =>
                    decodeThreadReadResult(page).pipe(
                      Effect.mapError(
                        (error) =>
                          new OrchestratorMcpFailure({
                            code: "orchestration_error",
                            message: String(error),
                          }),
                      ),
                    ),
                  ),
                ),
              { ...query, maxResponseBytes: SESSION_VIEW_MAX_RESPONSE_BYTES },
            ),
          );
          return HttpServerResponse.jsonUnsafe(output, { status: 200 });
        }).pipe(
          Effect.catchTags({
            OrchestratorMcpFailure: (error) =>
              Effect.succeed(
                HttpServerResponse.jsonUnsafe(
                  { code: error.code, message: error.message },
                  { status: FAILURE_STATUS[error.code] ?? 500 },
                ),
              ),
          }),
        ),
      ).pipe(
        Effect.map((response) =>
          HttpServerResponse.setHeader(response, "cache-control", "no-store"),
        ),
      ),
    );
  }),
);

export const layer = layerRoutes.pipe(Layer.provide(OrchestratorMcpService.layer));
