import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as AcpError from "../errors.ts";
import { makeInMemoryStdio } from "../_internal/stdio.ts";
import * as AcpProtocol from "../protocol.ts";
import * as OutgoingIdleClose from "./outgoingIdleClose.ts";

const encodeUnknownJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encoder = new TextEncoder();

it.layer(NodeServices.layer)("effect-acp outgoing idle close", (it) => {
  it.effect("endOutgoingIfIdle closes outgoing only when idle and rejects later writes", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const terminations = yield* Ref.make(0);
      const writerExit = yield* Deferred.make<{ readonly intentionalEnd: boolean }>();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onTermination: () => Ref.update(terminations, (count) => count + 1),
        testHooks: {
          onOutgoingWriterExit: (detail) =>
            Deferred.succeed(writerExit, detail).pipe(Effect.asVoid),
        },
      });

      assert.isTrue(yield* transport.endOutgoingIfIdle);
      assert.isFalse(yield* transport.endOutgoingIfIdle);
      const exitDetail = yield* Deferred.await(writerExit);
      assert.isTrue(exitDetail.intentionalEnd);
      assert.equal(yield* Ref.get(terminations), 0);

      const postEndExit = yield* transport.request("x/after-end", {}).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(postEndExit));

      yield* Queue.end(input);
    }),
  );

  it.effect(
    "endOutgoingIfIdle returns false while a client request is in-flight even after RPC Interrupt",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio,
          serverRequestMethods: new Set(),
        });

        const requestId = AcpProtocol.RPC_REQUEST_ID_START;
        yield* transport.clientProtocol.send(0, {
          _tag: "Request",
          id: requestId,
          tag: "session/close",
          payload: { sessionId: "s-1" },
          headers: [],
        });
        yield* Queue.take(output);

        // Simulate timed-out RpcClient sending dropped Interrupt.
        yield* transport.clientProtocol.send(0, {
          _tag: "Interrupt",
          requestId,
        });
        assert.isFalse(yield* transport.endOutgoingIfIdle);

        // Agent replies; client request count clears so idle close succeeds.
        yield* Queue.offer(
          input,
          encoder.encode(
            `${encodeUnknownJsonString({ jsonrpc: "2.0", id: requestId, result: {} })}\n`,
          ),
        );
        const reply = yield* Deferred.make<unknown>();
        yield* transport.clientProtocol
          .run(0, (message) => Deferred.succeed(reply, message).pipe(Effect.asVoid))
          .pipe(Effect.forkScoped);
        yield* Deferred.await(reply);

        assert.isTrue(yield* transport.endOutgoingIfIdle);
        yield* Queue.end(input);
      }),
  );

  it.effect(
    "endOutgoingIfIdle returns false while an incoming agent request or its reply flush is pending",
    () =>
      Effect.gen(function* () {
        const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const releaseFlush = yield* Deferred.make<void>();
        const flushStarted = yield* Deferred.make<void>();
        const incomingSeen = yield* Deferred.make<void>();
        const stdio = Stdio.make({
          args: Effect.succeed([]),
          stdin: Stream.fromQueue(input),
          stdout: () =>
            Sink.forEach(() =>
              Deferred.succeed(flushStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFlush)),
              ),
            ),
          stderr: () => Sink.drain,
        });
        const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio,
          serverRequestMethods: new Set(["fs/read_text_file"]),
          onIncomingRequest: () => Deferred.succeed(incomingSeen, undefined).pipe(Effect.asVoid),
        });

        yield* Queue.offer(
          input,
          encoder.encode(
            `${encodeUnknownJsonString({
              jsonrpc: "2.0",
              id: "agent-req-1",
              method: "fs/read_text_file",
              params: { path: "/tmp/a" },
            })}\n`,
          ),
        );
        yield* Deferred.await(incomingSeen);
        assert.isFalse(yield* transport.endOutgoingIfIdle);

        const sendReply = yield* transport.serverProtocol
          .send(0, {
            _tag: "Exit",
            requestId: "agent-req-1",
            exit: { _tag: "Success", value: { content: "ok" } },
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(flushStarted);
        // Reply admitted (agent request count decremented), but writer flush ack is still pending.
        assert.isFalse(yield* transport.endOutgoingIfIdle);

        yield* Deferred.succeed(releaseFlush, undefined);
        yield* Fiber.join(sendReply);
        assert.isTrue(yield* transport.endOutgoingIfIdle);
        yield* Queue.end(input);
      }),
  );

  it.effect("endOutgoingIfIdle returns false after connection termination", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const terminated = yield* Deferred.make<void>();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onTermination: () => Deferred.succeed(terminated, undefined).pipe(Effect.asVoid),
      });

      yield* Queue.end(input);
      yield* Deferred.await(terminated);
      assert.isFalse(yield* transport.endOutgoingIfIdle);
    }),
  );

  it.effect("admitOutgoingWrite and rollbackOutgoingWrite keep request counts balanced", () =>
    Effect.gen(function* () {
      const baseState: OutgoingIdleClose.TrackedOutgoingWriterState = {
        outstandingAcknowledgements: new Set(),
        idleTracker: OutgoingIdleClose.emptyOutgoingIdleTracker,
        intentionalEnd: false,
      };
      const withAgentReq = OutgoingIdleClose.recordIncomingAgentRequest(baseState, "agent-1");
      assert.equal(withAgentReq.idleTracker.pendingAgentRequestCounts.get("agent-1"), 1);

      const ack = yield* Deferred.make<void, AcpError.AcpError>();
      const [[exitErr, exitAdmission], afterExitAdmit] = OutgoingIdleClose.admitOutgoingWrite(
        withAgentReq,
        {
          _tag: "Exit",
          requestId: "agent-1",
          exit: { _tag: "Success", value: {} },
        },
        ack,
        AcpProtocol.acpRequestIdentity,
      );
      assert.isUndefined(exitErr);
      assert.isTrue(exitAdmission.decrementedAgent);
      assert.equal(afterExitAdmit.idleTracker.pendingAgentRequestCounts.size, 0);
      assert.equal(afterExitAdmit.outstandingAcknowledgements.size, 1);

      const rolledBack = OutgoingIdleClose.rollbackOutgoingWrite(afterExitAdmit, exitAdmission);
      assert.equal(rolledBack.idleTracker.pendingAgentRequestCounts.get("agent-1"), 1);
      assert.equal(rolledBack.outstandingAcknowledgements.size, 0);

      let ended = false;
      const [blocked, stillOpen] = OutgoingIdleClose.tryEndOutgoingIfIdle(rolledBack, false, () => {
        ended = true;
      });
      assert.isFalse(blocked);
      assert.isFalse(ended);
      assert.isFalse(stillOpen.intentionalEnd);
    }),
  );
});
