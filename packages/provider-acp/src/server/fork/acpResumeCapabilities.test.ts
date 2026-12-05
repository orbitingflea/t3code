import { assert, describe, it } from "@effect/vitest";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  acpAgentFingerprint,
  createAcpResumeCapabilityTracker,
  recordInitialResumeRejection,
  recordResumeMethodRejectionIfUnsupported,
  resolveAcpResumeMethod,
} from "./acpResumeCapabilities.ts";

function makeInit(options: {
  readonly name?: string;
  readonly version?: string;
  readonly protocolVersion?: number;
  readonly loadSession?: boolean;
  readonly resume?: boolean;
}): EffectAcpSchema.InitializeResponse {
  return {
    protocolVersion: options.protocolVersion ?? 1,
    ...(options.name !== undefined || options.version !== undefined
      ? {
          agentInfo: {
            name: options.name ?? "agent",
            version: options.version ?? "1.0.0",
          },
        }
      : {}),
    agentCapabilities: {
      ...(options.loadSession !== undefined ? { loadSession: options.loadSession } : {}),
      ...(options.resume === true ? { sessionCapabilities: { resume: {} } } : {}),
    },
  };
}

describe("resolveAcpResumeMethod", () => {
  it("selects load before resume in auto/default mode and returns null when neither is advertised", () => {
    assert.equal(
      resolveAcpResumeMethod(makeInit({ loadSession: true, resume: true }), undefined),
      "load",
    );
    assert.equal(
      resolveAcpResumeMethod(makeInit({ loadSession: true, resume: true }), "auto"),
      "load",
    );
    assert.equal(
      resolveAcpResumeMethod(makeInit({ loadSession: false, resume: true }), "auto"),
      "resume",
    );
    assert.equal(
      resolveAcpResumeMethod(makeInit({ loadSession: false, resume: false }), "auto"),
      null,
    );
  });

  it("requires sessionCapabilities.resume in resume-only mode even when loadSession is true", () => {
    assert.equal(
      resolveAcpResumeMethod(makeInit({ loadSession: true, resume: false }), "resume"),
      null,
    );
    assert.equal(
      resolveAcpResumeMethod(makeInit({ loadSession: true, resume: true }), "resume"),
      "resume",
    );
    assert.equal(
      resolveAcpResumeMethod(makeInit({ loadSession: false, resume: true }), "resume"),
      "resume",
    );
  });
});

describe("acpAgentFingerprint", () => {
  it("distinguishes name, version, protocolVersion, loadSession, and resume support", () => {
    const base = makeInit({
      name: "agy",
      version: "1.5.23",
      protocolVersion: 1,
      loadSession: true,
      resume: true,
    });
    assert.equal(
      acpAgentFingerprint(base),
      acpAgentFingerprint(
        makeInit({
          name: "agy",
          version: "1.5.23",
          protocolVersion: 1,
          loadSession: true,
          resume: true,
        }),
      ),
    );
    assert.notEqual(
      acpAgentFingerprint(base),
      acpAgentFingerprint(
        makeInit({
          name: "agy",
          version: "1.5.24",
          protocolVersion: 1,
          loadSession: true,
          resume: true,
        }),
      ),
    );
    assert.notEqual(
      acpAgentFingerprint(base),
      acpAgentFingerprint(
        makeInit({
          name: "agy",
          version: "1.5.23",
          protocolVersion: 2,
          loadSession: true,
          resume: true,
        }),
      ),
    );
    assert.notEqual(
      acpAgentFingerprint(base),
      acpAgentFingerprint(
        makeInit({
          name: "agy",
          version: "1.5.23",
          protocolVersion: 1,
          loadSession: false,
          resume: true,
        }),
      ),
    );
    assert.notEqual(
      acpAgentFingerprint(base),
      acpAgentFingerprint(
        makeInit({
          name: "agy",
          version: "1.5.23",
          protocolVersion: 1,
          loadSession: true,
          resume: false,
        }),
      ),
    );
  });
});

describe("createAcpResumeCapabilityTracker", () => {
  it("keeps Antigravity resume-only load-only agents non-resumable and preserves resume rejection across load success or load rejection", () => {
    const tracker = createAcpResumeCapabilityTracker();
    const loadOnly = makeInit({ name: "agy", version: "1.5.0", loadSession: true, resume: false });
    tracker.commit(loadOnly);
    assert.equal(tracker.canResumeAfterRestart(loadOnly, "resume"), false);
    assert.equal(tracker.canResumeAfterRestart(loadOnly, "auto"), true);

    const both = makeInit({ name: "agy", version: "1.5.23", loadSession: true, resume: true });
    tracker.commit(both);
    assert.equal(tracker.canResumeAfterRestart(both, "resume"), true);

    tracker.recordRejection(both, "resume");
    assert.equal(tracker.canResumeAfterRestart(both, "resume"), false);

    // Second rejection on load preserves prior resume rejection.
    tracker.recordRejection(both, "load");
    assert.equal(tracker.isRejected(both, "resume"), true);
    assert.equal(tracker.isRejected(both, "load"), true);

    // Successful load clears only load, preserving resume rejection.
    tracker.clearRejection(both, "load");
    assert.equal(tracker.isRejected(both, "load"), false);
    assert.equal(tracker.isRejected(both, "resume"), true);
    assert.equal(tracker.canResumeAfterRestart(both, "resume"), false);
  });

  it("preserves rejections per fingerprint, prunes old fingerprints on commit, and preserves same-fingerprint rejection on commit", () => {
    const tracker = createAcpResumeCapabilityTracker();
    const v1 = makeInit({ name: "agent", version: "1.0.0", loadSession: true, resume: true });
    const v2 = makeInit({ name: "agent", version: "2.0.0", loadSession: true, resume: true });

    tracker.commit(v1);
    tracker.recordRejection(v1, "load");
    tracker.recordRejection(v2, "load");
    assert.equal(tracker.isRejected(v1, "load"), true);
    assert.equal(tracker.isRejected(v2, "load"), true);

    // Committing same fingerprint preserves its rejection.
    tracker.commit(v1);
    assert.equal(tracker.isRejected(v1, "load"), true);
    assert.equal(tracker.isRejected(v2, "load"), false);
    assert.equal(tracker.canResumeAfterRestart(v1, "auto"), false);

    // Committing a new fingerprint prunes old rejections and restores resumability.
    tracker.commit(v2);
    assert.equal(tracker.isRejected(v1, "load"), false);
    assert.equal(tracker.canResumeAfterRestart(v2, "auto"), true);
  });

  it("tracks post-teardown init observations only when active setup is absent", () => {
    const tracker = createAcpResumeCapabilityTracker();
    const v1 = makeInit({ name: "agent", version: "1.0.0", loadSession: true });
    const downgraded = makeInit({ name: "agent", version: "0.9.0", loadSession: false });
    const v2 = makeInit({ name: "agent", version: "2.0.0", loadSession: true });

    tracker.commit(v1);
    assert.equal(tracker.canResumeAfterRestart(v1, "auto"), true);

    // Active setup present: observeInitWhenNoActive does not overwrite lastObservedInit.
    tracker.observeInitWhenNoActive(downgraded, true);
    assert.equal(tracker.lastObservedInit, v1);

    // Active setup cleared after teardown: observing downgraded binary flips canResumeAfterRestart to false.
    tracker.observeInitWhenNoActive(downgraded, false);
    assert.equal(tracker.canResumeAfterRestart(null, "auto"), false);

    // Post-teardown new fingerprint with -32601 stays non-resumable.
    tracker.observeInitWhenNoActive(v2, false);
    assert.equal(tracker.canResumeAfterRestart(null, "auto"), true);
    tracker.recordRejection(v2, "load");
    assert.equal(tracker.canResumeAfterRestart(null, "auto"), false);
  });

  it("attributes -32601 only for session/load and session/resume, ignoring authenticate and non--32601 errors", () => {
    const tracker = createAcpResumeCapabilityTracker();
    const init = makeInit({ name: "agy", version: "1.5.23", loadSession: true, resume: true });
    tracker.commit(init);

    recordResumeMethodRejectionIfUnsupported({
      tracker,
      init,
      op: "resume",
      error: new EffectAcpErrors.AcpRequestError({
        code: -32601,
        method: "authenticate",
        errorMessage: "authenticate not supported",
      }),
    });
    assert.equal(tracker.canResumeAfterRestart(init, "resume"), true);

    recordResumeMethodRejectionIfUnsupported({
      tracker,
      init,
      op: "resume",
      error: new EffectAcpErrors.AcpRequestError({
        code: -32002,
        method: "session/resume",
        errorMessage: "session not found",
      }),
    });
    assert.equal(tracker.canResumeAfterRestart(init, "resume"), true);

    recordInitialResumeRejection({
      tracker,
      failure: new EffectAcpErrors.AcpRequestError({
        code: -32601,
        method: "session/resume",
        errorMessage: "method not found",
      }),
      initialCapturedInit: init,
      fallbackInit: init,
      resumeMethod: "resume",
    });
    assert.equal(tracker.canResumeAfterRestart(init, "resume"), false);
  });
});
