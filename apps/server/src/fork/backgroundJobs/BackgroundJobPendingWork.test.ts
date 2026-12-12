import { describe, expect, it } from "vite-plus/test";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { toPendingBackgroundTask, waitedBackgroundJobs } from "./BackgroundJobPendingWork.ts";

describe("waitedBackgroundJobs", () => {
  const job = toPendingBackgroundTask({ id: "job_1234", name: "long build", command: "make" });

  it("makes an idle thread wait on its running jobs", () => {
    const tasks = waitedBackgroundJobs([job], false);
    expect(tasks).toEqual([
      {
        taskId: "background-job:job_1234",
        kind: "command",
        awaited: true,
        description: "long build",
      },
    ]);
    expect(backgroundWorkHoldsCompletion(tasks)).toBe(true);
  });

  it("waits on nothing while the thread has an active run", () => {
    expect(waitedBackgroundJobs([job], true)).toEqual([]);
  });
});
