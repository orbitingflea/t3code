import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  EXTERNAL_BROWSER_MIN_PROTOCOL_VERSION,
  EXTERNAL_BROWSER_OUTDATED_CLOSE_CODE,
  EXTERNAL_BROWSER_PROTOCOL_VERSION,
  ExternalBrowserWsClientMessage,
  ExternalBrowserWsServerMessage,
} from "@t3tools/contracts/externalBrowser";
import type { PreviewAutomationRequest } from "@t3tools/contracts/previewAutomation";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as Socket from "effect/socket/Socket";

import { Automation } from "./Automation.ts";
import { Dpop } from "./Dpop.ts";
import { PageEngine } from "./PageEngine.ts";
import { canServe } from "./PagePolicy.ts";
import * as Pairing from "./Pairing.ts";
import { call, WebExtension } from "./WebExtension.ts";
import {
  approvalSummaries,
  type PairedEnvironment,
  type State,
  tabSummaries,
  WorkerState,
} from "./WorkerState.ts";
import type { PopupConnection } from "../shared/PopupRpc.ts";

/** The environment closes a socket with this code once its session is revoked. */
const REVOKED_CLOSE_CODE = 4401;
// The environment pings every ten seconds; this long without a frame means the line is dead.
const SILENCE_LIMIT = "25 seconds";
// The environment drops a socket that sends a frame over 6 MiB; only a screenshot comes close.
const MAX_FRAME_BYTES = 5_500_000;
// The environment drops a state frame over 64 KiB and keeps showing the last one that fit,
// which would hide a site waiting for the user's answer. So approvals go in whole, and tabs
// fill what is left: these bounds keep the approvals alone well under the limit.
const MAX_STATE_FRAME_BYTES = 56 * 1024;
const MAX_STATE_APPROVALS = 16;
const MAX_STATE_URL_CHARS = 512;
const MAX_STATE_TITLE_CHARS = 256;
const REDIAL = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
  Schedule.jittered,
);

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(ExternalBrowserWsServerMessage),
);
const encodeMessage = Schema.encodeSync(Schema.fromJsonString(ExternalBrowserWsClientMessage));
const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
// A UTF-16 unit is at most three bytes of UTF-8, so a short frame needs no measuring.
const fits = (frame: string) =>
  frame.length * 3 <= MAX_FRAME_BYTES || textEncoder.encode(frame).length <= MAX_FRAME_BYTES;

type Response = Extract<ExternalBrowserWsClientMessage, { readonly type: "response" }>;

/** The response without its picture, which is the only part of one that is ever large. */
const withoutPicture = (response: Response): Response | undefined => {
  if (!response.ok || typeof response.result !== "object" || response.result === null) {
    return undefined;
  }
  const result = response.result as { readonly screenshot?: unknown };
  const shot = result.screenshot;
  if (typeof shot !== "object" || shot === null || !("data" in shot)) return undefined;
  const { width, height } = shot as { readonly width?: unknown; readonly height?: unknown };
  return { ...response, result: { ...result, screenshot: { width, height } } };
};

class SocketSilent extends Schema.TaggedError<SocketSilent>()("SocketSilent", {}) {}
class EnvironmentOutdated extends Schema.TaggedError<EnvironmentOutdated>()(
  "EnvironmentOutdated",
  {},
) {}

// Until the other side updates there is nothing to retry, but it may update at any time.
const OUTDATED_RECHECK = "5 minutes";

const OS_NAMES: Record<string, string> = {
  mac: "macOS",
  win: "Windows",
  linux: "Linux",
  cros: "ChromeOS",
  android: "Android",
  ios: "iOS",
};

/** The browser's name from its user agent; a fork is named before the engine it builds on. */
const browserNameOf = (userAgent: string) =>
  (
    [
      [/Edg\//, "Edge"],
      [/OPR\//, "Opera"],
      [/Vivaldi\//, "Vivaldi"],
      [/Zen\//, "Zen"],
      [/Firefox\//, "Firefox"],
      [/Chrome\//, "Chrome"],
      [/Safari\//, "Safari"],
    ] as const
  ).find(([pattern]) => pattern.test(userAgent))?.[1] ?? "Browser";

/** How this browser introduces itself to an environment and its user. */
export const describeBrowser = Effect.gen(function* () {
  const api = yield* WebExtension;
  const platform = yield* call("runtime.getPlatformInfo", () => api.runtime.getPlatformInfo()).pipe(
    Effect.map(({ os }) => OS_NAMES[os] ?? os),
    Effect.orElseSucceed(() => "unknown"),
  );
  const browserName = browserNameOf(globalThis.navigator?.userAgent ?? "");
  return { browserName, os: platform, label: `${browserName} on ${platform}` };
});

/** Keeps one socket to each enabled environment, redialing until its session is revoked. */
export class Connections extends Context.Service<
  Connections,
  {
    /** Dials the environment, replacing any socket it has once the replacement is welcomed. */
    readonly connect: (environmentId: EnvironmentId) => Effect.Effect<void>;
    readonly disconnect: (
      environmentId: EnvironmentId,
      options?: { readonly wait?: boolean },
    ) => Effect.Effect<void>;
  }
>()("@t3tools/browser-extension/background/Connections") {}

export const layer = Layer.effect(
  Connections,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const api = yield* WebExtension;
    const state = yield* WorkerState;
    const automation = yield* Automation;
    const engine = yield* PageEngine;
    const dpop = yield* Dpop;
    const httpClient = yield* HttpClient.HttpClient;
    const webSocket = yield* Socket.WebSocketConstructor;
    const browser = yield* describeBrowser;
    const sockets = yield* FiberMap.make<number>();
    let nextGeneration = 0;
    const slots = new Map<
      EnvironmentId,
      {
        live: number | undefined;
        pending: number | undefined;
        readonly running: Set<number>;
      }
    >();

    const slotOf = (environmentId: EnvironmentId) => {
      let slot = slots.get(environmentId);
      if (slot === undefined) {
        slot = { live: undefined, pending: undefined, running: new Set() };
        slots.set(environmentId, slot);
      }
      return slot;
    };

    const pruneSlot = (environmentId: EnvironmentId) => {
      const slot = slots.get(environmentId);
      if (
        slot !== undefined &&
        slot.live === undefined &&
        slot.pending === undefined &&
        slot.running.size === 0
      ) {
        slots.delete(environmentId);
      }
    };

    const isLive = (environmentId: EnvironmentId, generation: number) =>
      slots.get(environmentId)?.live === generation;
    const isPending = (environmentId: EnvironmentId, generation: number) =>
      slots.get(environmentId)?.pending === generation;
    const isCurrent = (environmentId: EnvironmentId, generation: number) =>
      isLive(environmentId, generation) || isPending(environmentId, generation);

    const interruptGeneration = (generation: number) =>
      FiberMap.remove(sockets, generation).pipe(
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.asVoid,
      );

    const claimExclusiveSlot = (
      environmentId: EnvironmentId,
      generation: number,
      nextPending: boolean,
    ) =>
      Effect.suspend(() => {
        const slot = slots.get(environmentId);
        if (slot === undefined || (slot.live !== generation && slot.pending !== generation)) {
          return Effect.succeed(false);
        }
        const others: Array<number> = [];
        if (slot.live !== undefined && slot.live !== generation) others.push(slot.live);
        if (slot.pending !== undefined && slot.pending !== generation) others.push(slot.pending);
        slot.live = undefined;
        slot.pending = nextPending ? generation : undefined;
        pruneSlot(environmentId);
        return Effect.forEach(others, interruptGeneration, { discard: true }).pipe(Effect.as(true));
      });

    const setConnection = (environmentId: EnvironmentId, connection: PopupConnection) =>
      state.update((current) =>
        current.connections[environmentId] === connection
          ? current
          : { ...current, connections: { ...current.connections, [environmentId]: connection } },
      );

    const patchEnvironment = (environmentId: EnvironmentId, patch: Partial<PairedEnvironment>) =>
      state.update((current) => ({
        ...current,
        environments: current.environments.map((paired) =>
          paired.environmentId === environmentId ? { ...paired, ...patch } : paired,
        ),
      }));

    const stateFrame = (current: State, environmentId: EnvironmentId) => {
      const pendingApprovals = approvalSummaries(current, environmentId)
        .slice(0, MAX_STATE_APPROVALS)
        .map((approval) => ({ ...approval, url: approval.url.slice(0, MAX_STATE_URL_CHARS) }));
      const tabs = tabSummaries(current, environmentId).map((tab) => ({
        ...tab,
        url: tab.url === null ? null : tab.url.slice(0, MAX_STATE_URL_CHARS),
        title: tab.title === null ? null : tab.title.slice(0, MAX_STATE_TITLE_CHARS),
      }));
      for (let count = tabs.length; ; count = Math.floor(count / 2)) {
        const frame = encodeMessage({
          type: "state",
          tabs: tabs.slice(0, count),
          pendingApprovals,
        });
        if (count === 0 || textEncoder.encode(frame).length <= MAX_STATE_FRAME_BYTES) return frame;
      }
    };

    const saveToken = (environment: PairedEnvironment, generation: number) =>
      Effect.suspend(() =>
        isCurrent(environment.environmentId, generation)
          ? patchEnvironment(environment.environmentId, {
              accessToken: environment.accessToken,
              expiresAtMs: environment.expiresAtMs,
            })
          : Effect.void,
      );

    /** Keeps the session's token ahead of its end for as long as the socket is open. */
    const keepRenewed = Effect.fnUntraced(function* (
      paired: PairedEnvironment,
      generation: number,
    ) {
      let environment = paired;
      while (true) {
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.sleep(
          Math.max(5_000, environment.expiresAtMs - Pairing.RENEW_BEFORE_EXPIRY_MS - now),
        );
        // The network may be down for a moment, and a proof can be refused for the clock's
        // sake; only the session's own end stops this.
        const renewed = yield* Pairing.renew(environment).pipe(
          Effect.provideService(Dpop, dpop),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.catchIf(
            (error) => !error.revoked,
            () => Effect.succeed(environment),
          ),
        );
        if (renewed !== environment) yield* saveToken(renewed, generation);
        environment = renewed;
      }
    });

    /** Runs until the socket ends. It fails when the environment never welcomed this browser. */
    // Untraced: its span would stay open for the socket's life.
    const serve = Effect.fnUntraced(function* (
      socket: Socket.Socket,
      environment: PairedEnvironment,
      generation: number,
    ) {
      const { environmentId } = environment;
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;
      const send = (message: ExternalBrowserWsClientMessage) =>
        writer.write(encodeMessage(message));
      let welcomed = false;
      const chosenName = (yield* state.get).browserName;

      yield* send({
        type: "hello",
        protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
        clientId: state.clientId,
        ...(chosenName === null
          ? { label: browser.label, browserName: browser.browserName }
          : { label: `${chosenName} on ${browser.os}`, browserName: chosenName, named: true }),
        appName: browser.browserName,
        os: browser.os,
        // "This machine's localhost is the environment's" takes both: the environment was
        // paired at a loopback address, and the user lets its agents reach this machine.
        loopbackShared:
          environment.localNetwork &&
          isLocalLoopbackHost(new URL(environment.httpBaseUrl).hostname),
        // None, where this browser cannot protect the user from the environment's pages.
        supportedOperations: canServe(environment, api) ? engine.operations : [],
      });

      const answer = Effect.fnUntraced(function* (request: PreviewAutomationRequest) {
        const response = yield* automation.execute(environmentId, request);
        const frame = encodeMessage(response);
        if (fits(frame)) return yield* writer.write(frame);
        // A snapshot's text is worth more than its picture, and reads as one that has none.
        const textOnly = withoutPicture(response);
        const smaller = textOnly === undefined ? undefined : encodeMessage(textOnly);
        yield* smaller !== undefined && fits(smaller)
          ? writer.write(smaller)
          : send({
              type: "response",
              requestId: request.requestId,
              ok: false,
              error: {
                _tag: "PreviewAutomationResultTooLargeError",
                message: "The result is too large to send.",
                detail: { maximumBytes: MAX_FRAME_BYTES },
              },
            });
      });

      const receive = Effect.fnUntraced(function* (chunk: Uint8Array | string) {
        const message = Option.getOrUndefined(
          decodeMessage(typeof chunk === "string" ? chunk : textDecoder.decode(chunk)),
        );
        if (message === undefined) return;
        switch (message.type) {
          case "welcome": {
            if (welcomed) return;
            if (message.protocolVersion < EXTERNAL_BROWSER_MIN_PROTOCOL_VERSION) {
              return yield* new EnvironmentOutdated();
            }
            const slot = slots.get(environmentId);
            if (slot?.pending !== generation) {
              return yield* Effect.interrupt;
            }
            welcomed = true;
            slot.pending = undefined;
            const previousLive = slot.live;
            slot.live = generation;
            if (previousLive !== undefined && previousLive !== generation) {
              yield* interruptGeneration(previousLive);
            }
            yield* setConnection(environmentId, "connected");
            // Each state replaces the last, so only a change is worth a frame.
            yield* state.changes.pipe(
              Stream.map((current) => stateFrame(current, environmentId)),
              Stream.changes,
              Stream.runForEach((frame) =>
                isLive(environmentId, generation) ? writer.write(frame) : Effect.void,
              ),
              Effect.ignore,
              Effect.forkScoped,
            );
            return;
          }
          case "ping":
            if (!isCurrent(environmentId, generation)) return;
            // Calling an extension API is what tells every browser this worker is still in use.
            yield* call("runtime.getPlatformInfo", () => api.runtime.getPlatformInfo()).pipe(
              Effect.ignore,
            );
            return yield* send({ type: "pong" });
          case "pong":
            return;
          case "request":
            if (!welcomed || !isLive(environmentId, generation)) return;
            yield* answer(message.request).pipe(Effect.ignore, Effect.forkScoped);
            return;
          case "originDecision":
            if (!welcomed || !isLive(environmentId, generation)) return;
            return yield* automation.decide(message.approvalId, message.decision, environmentId);
        }
      });

      const ended = yield* reader.pull.pipe(
        Effect.timeoutOrElse({
          duration: SILENCE_LIMIT,
          orElse: () => Effect.fail(new SocketSilent()),
        }),
        Effect.flatMap((chunks) => Effect.forEach(chunks, receive, { discard: true })),
        Effect.forever,
        Effect.raceFirst(keepRenewed(environment, generation)),
        Effect.flip,
      );
      if (
        (ended._tag === "SocketError" &&
          ended.reason._tag === "SocketCloseError" &&
          ended.reason.code === REVOKED_CLOSE_CODE) ||
        (ended._tag === "PairingError" && ended.revoked)
      ) {
        return "revoked" as const;
      }
      if (
        ended._tag === "SocketError" &&
        ended.reason._tag === "SocketCloseError" &&
        ended.reason.code === EXTERNAL_BROWSER_OUTDATED_CLOSE_CODE
      ) {
        return "extensionOutdated" as const;
      }
      if (ended._tag === "EnvironmentOutdated") return "environmentOutdated" as const;
      if (welcomed) return "closed" as const;
      return yield* ended;
    });

    /** One socket, from dialing to its end. It fails when it never connected. */
    const dial = Effect.fn("Connections.dial")(function* (
      environmentId: EnvironmentId,
      generation: number,
    ) {
      if (!isPending(environmentId, generation)) return "stopped" as const;
      const find = Effect.map(state.get, (current) =>
        current.environments.find((candidate) => candidate.environmentId === environmentId),
      );
      const paired = yield* find;
      if (paired === undefined || !paired.enabled || paired.revoked) return "stopped" as const;
      if (slots.get(environmentId)?.live === undefined) {
        yield* setConnection(environmentId, "connecting");
      }
      const open = Effect.fnUntraced(function* (newToken: boolean) {
        const saved = (yield* find) ?? paired;
        const environment = yield* Pairing.renew(saved, newToken);
        if (environment !== saved) yield* saveToken(environment, generation);
        const url = yield* Pairing.socketUrl(environment);
        return { environment, socket: yield* Socket.makeWebSocket(url) };
      });
      const opened = yield* open(false).pipe(
        // A refusal that does not say the session ended may be the token's or the clock's
        // doing: one new token is tried, and a second refusal waits out the redial backoff.
        Effect.catchIf(
          (error) => error._tag === "PairingError" && error.unauthorized && !error.revoked,
          () => open(true),
        ),
        Effect.provideService(Dpop, dpop),
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.provideService(Socket.WebSocketConstructor, webSocket),
        Effect.catchIf(
          (error) => error._tag === "PairingError" && error.revoked,
          () => Effect.succeed("revoked" as const),
        ),
      );
      return opened === "revoked"
        ? opened
        : !isPending(environmentId, generation)
          ? ("stopped" as const)
          : yield* serve(opened.socket, opened.environment, generation);
    }, Effect.scoped);

    const run = (environmentId: EnvironmentId, generation: number) =>
      dial(environmentId, generation).pipe(
        Effect.tapError(() =>
          isPending(environmentId, generation) && slots.get(environmentId)?.live === undefined
            ? setConnection(environmentId, "offline")
            : Effect.void,
        ),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- connection supervisor: a paired browser redials with capped backoff until it is unpaired, disabled, superseded or revoked, which interrupts this fiber or ends the dial
        Effect.retry({
          schedule: REDIAL,
          while: () => isPending(environmentId, generation),
        }),
        Effect.orElseSucceed(() => "stopped" as const),
        Effect.flatMap((outcome) => {
          if (outcome === "revoked") {
            return claimExclusiveSlot(environmentId, generation, false).pipe(
              Effect.flatMap((claimed) =>
                claimed
                  ? patchEnvironment(environmentId, { revoked: true }).pipe(
                      Effect.andThen(setConnection(environmentId, "offline")),
                      Effect.as("revoked" as const),
                    )
                  : Effect.succeed("stopped" as const),
              ),
            );
          }
          if (outcome === "extensionOutdated" || outcome === "environmentOutdated") {
            return claimExclusiveSlot(environmentId, generation, true).pipe(
              Effect.flatMap((claimed) =>
                claimed
                  ? setConnection(environmentId, outcome).pipe(Effect.as(outcome))
                  : Effect.succeed("stopped" as const),
              ),
            );
          }
          if (outcome === "closed") {
            const slot = slots.get(environmentId);
            if (slot === undefined || slot.live !== generation) {
              return Effect.succeed("stopped" as const);
            }
            slot.live = undefined;
            if (slot.pending !== undefined) {
              return setConnection(environmentId, "connecting").pipe(Effect.as("stopped" as const));
            }
            slot.pending = generation;
            return setConnection(environmentId, "offline").pipe(Effect.as("closed" as const));
          }
          return Effect.succeed(outcome);
        }),
        // A socket that had connected and dropped is dialed again, from a short wait.
        Effect.repeat({
          schedule: Schedule.spaced("1 second"),
          while: (outcome) => outcome === "closed" && isPending(environmentId, generation),
        }),
        Effect.repeat({
          schedule: Schedule.spaced(OUTDATED_RECHECK),
          while: (outcome) =>
            (outcome === "extensionOutdated" || outcome === "environmentOutdated") &&
            isPending(environmentId, generation),
        }),
        Effect.ensuring(
          Effect.suspend(() => {
            const slot = slots.get(environmentId);
            if (slot === undefined) return Effect.void;
            slot.running.delete(generation);
            const wasLive = slot.live === generation;
            const wasPending = slot.pending === generation;
            if (wasLive) slot.live = undefined;
            if (wasPending) slot.pending = undefined;
            const hasLive = slot.live !== undefined;
            const hasPending = slot.pending !== undefined;
            pruneSlot(environmentId);
            if ((!wasLive && !wasPending) || hasLive) return Effect.void;
            return setConnection(environmentId, hasPending ? "connecting" : "offline");
          }),
        ),
      );

    const connect = Effect.fn("Connections.connect")(function* (environmentId: EnvironmentId) {
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const slot = slotOf(environmentId);
          const previousPending = slot.pending;
          const generation = ++nextGeneration;
          slot.pending = generation;
          slot.running.add(generation);
          if (previousPending !== undefined) {
            yield* interruptGeneration(previousPending);
          }
          yield* FiberMap.run(sockets, generation, run(environmentId, generation));
        }),
      );
    });

    const disconnect = Effect.fn("Connections.disconnect")(function* (
      environmentId: EnvironmentId,
      options?: { readonly wait?: boolean },
    ) {
      const toStop = yield* Effect.sync(() => {
        const slot = slots.get(environmentId);
        if (slot === undefined) return [] as ReadonlyArray<number>;
        const running = [...slot.running];
        slot.live = undefined;
        slot.pending = undefined;
        pruneSlot(environmentId);
        return running;
      });
      if (options?.wait === false) {
        yield* Effect.forEach(toStop, interruptGeneration, { discard: true });
      } else {
        yield* Effect.forEach(toStop, (generation) => FiberMap.remove(sockets, generation), {
          concurrency: "unbounded",
          discard: true,
        });
      }
      const slot = slots.get(environmentId);
      if (slot?.live === undefined && slot?.pending === undefined) {
        yield* setConnection(environmentId, "offline");
      }
    });

    const connectIfMissing = (environmentId: EnvironmentId) =>
      Effect.suspend(() => {
        const slot = slots.get(environmentId);
        return slot?.live !== undefined || slot?.pending !== undefined
          ? Effect.void
          : connect(environmentId);
      });

    yield* state.recovered.pipe(
      Effect.flatMap((recovered) =>
        Effect.forEach(
          recovered,
          ({ environmentId, reconnect }) =>
            reconnect
              ? disconnect(environmentId).pipe(
                  Effect.andThen(automation.closeEnvironment(environmentId)),
                  Effect.andThen(
                    Effect.flatMap(state.get, (current) => {
                      const paired = current.environments.find(
                        (candidate) => candidate.environmentId === environmentId,
                      );
                      return paired !== undefined && paired.enabled && !paired.revoked
                        ? connect(environmentId)
                        : Effect.void;
                    }),
                  ),
                )
              : connectIfMissing(environmentId),
          { discard: true },
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );

    yield* Effect.forEach(
      (yield* state.get).environments,
      (paired) => connectIfMissing(paired.environmentId),
      { discard: true },
    );

    return Connections.of({
      connect,
      disconnect,
    });
  }),
);
