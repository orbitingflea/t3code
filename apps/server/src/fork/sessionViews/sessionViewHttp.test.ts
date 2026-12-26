import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts/orchestratorMcp";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import * as OrchestratorHandlers from "../../mcp/toolkits/orchestrator/handlers.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import { makeSessionViewThreadDetail, makeSessionViewTimelineItem } from "./sessionView.testkit.ts";
import * as SessionViewHttp from "./sessionViewHttp.ts";
import type { SessionViewOutput } from "./sessionViewReader.ts";

const remoteEnvId = EnvironmentId.make("env-remote");
const threadId = ThreadId.make("thread:session-view-http");
const runId = RunId.make("run:session-view-http-1");

const baseThread = makeSessionViewThreadDetail({
  threadId,
  projectId: ProjectId.make("project:session-view-http"),
  title: "Session view HTTP test",
  latestRunId: runId,
  itemCount: 2,
});

const makeItem = (position: number, text: string) =>
  makeSessionViewTimelineItem({
    position,
    itemId: `item-${position}`,
    sourceThreadId: threadId,
    runId,
    type: position % 2 === 0 ? "user_message" : "assistant_message",
    createdBy: position % 2 === 0 ? "user" : "agent",
    text,
  });

const makeReadResult = (
  items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>,
  thread: OrchestratorMcpThreadDetail = baseThread,
): OrchestratorMcpThreadReadResult => ({
  thread,
  recentRuns: [],
  items,
  nextPosition: items.at(-1)?.position ?? null,
  hasMore: false,
});

const decodePeerResult = <S extends Schema.Decoder<unknown>>(schema: S, value: unknown) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(Effect.orDie);

let readThreadImpl: OrchestratorMcpService.OrchestratorMcpServiceShape["readThread"] = () =>
  Effect.die("unexpected readThread");
let peerCallImpl: (input: { readonly environmentId: EnvironmentId }) => unknown = () => {
  throw new Error("unexpected peer call");
};

const baseSupport = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "session-view-http-",
  name: "session-view-http",
  settings: { threadGroupsEnabled: false },
});

const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provideMerge(baseSupport),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerOrchestratorMcp = Layer.effect(
  OrchestratorMcpService.OrchestratorMcpService,
  Effect.map(OrchestratorMcpService.OrchestratorMcpService, (real) =>
    OrchestratorMcpService.OrchestratorMcpService.of({
      ...real,
      readThread: (scope, input, options) => readThreadImpl(scope, input, options),
    }),
  ),
).pipe(Layer.provide(OrchestratorMcpService.layer), Layer.provide(baseSupport));

const layerPeerForwarding = PeerForwarding.layer.pipe(
  Layer.provide(
    Layer.succeed(
      PeerMcpClient.PeerMcpClient,
      PeerMcpClient.PeerMcpClient.of({
        call: (input) => decodePeerResult(input.success, peerCallImpl(input)),
      }),
    ),
  ),
  Layer.provide(baseSupport),
);

const harnessLayer = HttpRouter.serve(SessionViewHttp.layerRoutes, {
  disableListenLog: true,
  disableLogger: true,
}).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provideMerge(Layer.mergeAll(layerOrchestratorMcp, layerPeerForwarding)),
  Layer.provideMerge(layerAuth),
);

const getView = (query: string, auth: string | null) =>
  Effect.flatMap(HttpClient.HttpClient, (client) => {
    const req = HttpClientRequest.get(`${SessionViewHttp.SESSION_VIEW_HTTP_PATH}?${query}`);
    return client.execute(
      auth === null ? req : HttpClientRequest.setHeader(req, "authorization", auth),
    );
  });

const issueBearer = (scope: typeof AuthOrchestrationReadScope | typeof AuthFilesystemReadScope) =>
  Effect.flatMap(EnvironmentAuth.EnvironmentAuth, (auth) =>
    Effect.map(auth.issueSession({ scopes: [scope] }), (session) => `Bearer ${session.token}`),
  );

it.layer(harnessLayer)("session view HTTP route", (it) => {
  it.effect("enforces auth, scope, DPoP challenge, no-store, validation, and local reads", () =>
    Effect.gen(function* () {
      let observedMaxResultBytes: number | undefined;
      let observedRunId: string | undefined;
      readThreadImpl = (_scope, input, options) => {
        observedMaxResultBytes = options?.maxResultBytes;
        observedRunId = input.runId;
        return Effect.succeed(
          makeReadResult(
            [makeItem(0, "hello"), makeItem(1, "world")].filter(
              (item) => input.afterPosition === undefined || item.position > input.afterPosition,
            ),
          ),
        );
      };
      const readerAuth = yield* issueBearer(AuthOrchestrationReadScope);
      const fsAuth = yield* issueBearer(AuthFilesystemReadScope);

      for (const [header, status, wwwAuth] of [
        [null, 401, undefined],
        ["DPoP invalid-token", 401, "DPoP"],
        [fsAuth, 403, undefined],
      ] as const) {
        const res = yield* getView(`threadId=${threadId}`, header);
        assert.strictEqual(res.status, status);
        assert.strictEqual(res.headers["cache-control"], "no-store");
        assert.strictEqual(res.headers["www-authenticate"], wwwAuth);
      }

      for (const query of [
        "",
        `threadId=${threadId}&view=invalid`,
        `threadId=${threadId}&all=true`,
        `threadId=${threadId}&limit=5`,
        `threadId=${threadId}&afterPosition=-1`,
        `threadId=${threadId}&afterPosition=-1&limit=101`,
        `threadId=${threadId}&messages=101`,
        `threadId=${threadId}&itemId=item-0&afterPosition=-1&limit=1`,
        `threadId=${threadId}&itemId=item-0&runId=run-1`,
        `threadId=${threadId}&runId=%20%20`,
        `threadId=${threadId}&afterPosition=-1&limit=1&messages=5`,
        `threadId=${threadId}&afterPosition=-2&limit=1`,
      ]) {
        const bad = yield* getView(query, readerAuth);
        assert.strictEqual(bad.status, 400);
        assert.strictEqual(bad.headers["cache-control"], "no-store");
        const body = (yield* bad.json) as { readonly code: string; readonly message: string };
        assert.strictEqual(body.code, "invalid_request");
        assert.isFalse(body.message.includes("--"));
      }

      const ok = yield* getView(
        `threadId=${threadId}&view=trace&runId=run-42&afterPosition=-1&limit=2`,
        readerAuth,
      );
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(ok.headers["cache-control"], "no-store");
      const body = (yield* ok.json) as unknown as SessionViewOutput;
      assert.strictEqual(body.view, "trace");
      assert.deepStrictEqual(
        body.items.map((item) => item.position),
        [0, 1],
      );
      assert.strictEqual(observedMaxResultBytes, Number.POSITIVE_INFINITY);
      assert.strictEqual(observedRunId, "run-42");
    }),
  );

  it.effect("routes remote reads via PeerForwarding, strips disabled groups, and maps errors", () =>
    Effect.gen(function* () {
      const readerAuth = yield* issueBearer(AuthOrchestrationReadScope);

      let localCalls = 0;
      const forwardedTargets: Array<EnvironmentId> = [];
      readThreadImpl = () => {
        localCalls += 1;
        return Effect.fail(
          new OrchestratorMcpFailure({ code: "thread_not_found", message: "missing" }),
        );
      };
      peerCallImpl = (input) => {
        forwardedTargets.push(input.environmentId);
        return makeReadResult([makeItem(0, "from-remote")], {
          ...baseThread,
          group: { id: "g1", name: "Hidden" },
        });
      };

      const remoteRes = yield* getView(
        `threadId=${threadId}&environmentId=${remoteEnvId}&afterPosition=-1&limit=10`,
        readerAuth,
      );
      assert.strictEqual(remoteRes.status, 200);
      assert.strictEqual(localCalls, 0);
      assert.deepStrictEqual(forwardedTargets, [remoteEnvId]);
      const remoteBody = (yield* remoteRes.json) as unknown as SessionViewOutput;
      assert.isUndefined(remoteBody.thread.group);
      assert.strictEqual(remoteBody.items[0]?.text, "from-remote");

      const notFound = yield* getView(`threadId=${threadId}`, readerAuth);
      assert.strictEqual(notFound.status, 404);
      assert.strictEqual(notFound.headers["cache-control"], "no-store");

      readThreadImpl = () =>
        Effect.fail(new OrchestratorMcpFailure({ code: "run_not_found", message: "missing run" }));
      const runNotFound = yield* getView(`threadId=${threadId}&runId=run-missing`, readerAuth);
      assert.strictEqual(runNotFound.status, 404);
      assert.strictEqual(runNotFound.headers["cache-control"], "no-store");
    }),
  );

  it.effect("shares the historyReads concurrency limit with MCP thread reads", () =>
    Effect.gen(function* () {
      const readerAuth = yield* issueBearer(AuthOrchestrationReadScope);
      const readThread = yield* OrchestratorHandlers.makeThreadReadHandler;
      const environmentId = yield* Effect.flatMap(
        ServerEnvironment.ServerEnvironment,
        (env) => env.getEnvironmentId,
      );

      let active = 0;
      let peak = 0;
      const twoEntered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      readThreadImpl = () =>
        Effect.gen(function* () {
          active += 1;
          peak = Math.max(peak, active);
          if (active === 2) yield* Deferred.succeed(twoEntered, undefined);
          yield* Deferred.await(release);
          active -= 1;
          return makeReadResult([]);
        });

      const httpFibers = yield* Effect.forEach([0, 1], () =>
        Effect.forkChild(getView(`threadId=${threadId}&afterPosition=-1&limit=10`, readerAuth)),
      );
      yield* Deferred.await(twoEntered);
      const mcpFiber = yield* Effect.forkChild(
        readThread({ threadId, view: "trace", afterPosition: -1, limit: 10 }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId,
            requestNamespace: "mcp-test",
            thread: undefined,
            client: { sessionId: "mcp-session", label: "mcp-test", access: "read-only" },
            capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
            issuedAt: 0,
            linkedEnvironments: false,
            threadGroups: false,
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.strictEqual(active, 2);
      yield* Deferred.succeed(release, undefined);
      for (const response of yield* Effect.forEach(httpFibers, Fiber.join)) {
        assert.strictEqual(response.status, 200);
      }
      yield* Fiber.join(mcpFiber);
      assert.strictEqual(peak, 2);
    }),
  );

  it.effect("bounds serialized response size and stops fetching oversized chunked items", () =>
    Effect.gen(function* () {
      const readerAuth = yield* issueBearer(AuthOrchestrationReadScope);
      let chunkFetches = 0;
      const bigChunk = "a".repeat(20_000);
      readThreadImpl = (_scope, input) => {
        if (input.itemId !== undefined) {
          chunkFetches += 1;
          return Effect.succeed(
            makeReadResult([
              {
                ...makeItem(0, bigChunk),
                textTruncated: true,
                nextTextOffset: (input.textOffset ?? 0) + bigChunk.length,
              },
            ]),
          );
        }
        return Effect.succeed(
          makeReadResult([
            {
              ...makeItem(0, bigChunk),
              textTruncated: true,
              nextTextOffset: bigChunk.length,
            },
            makeItem(1, "second-item"),
          ]),
        );
      };

      const res = yield* getView(`threadId=${threadId}&afterPosition=-1&limit=10`, readerAuth);
      assert.strictEqual(res.status, 200);
      const rawText = yield* res.text;
      assert.isAtMost(Buffer.byteLength(rawText, "utf8"), 1_048_576);
      const body = JSON.parse(rawText) as SessionViewOutput;
      assert.strictEqual(body.items.length, 1);
      assert.strictEqual(body.hasMore, true);
      assert.strictEqual(body.truncated, true);
      assert.include(body.items[0]?.text ?? "", "... [truncated]");
      assert.isBelow(chunkFetches, 35);
    }),
  );
});
