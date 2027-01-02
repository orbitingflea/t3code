const RUNNER_INSTRUCTIONS_LINE =
  "- Multiple agents in this chat: `runner_create`, `runner_update`, `runner_remove`, `runner_post`, and `runner_board` (via `tool_search` when deferred) run parallel work sharing this window; use `delegate_task` when you need a result back.";

const UPSTREAM_FOLLOW_DELEGATE_LINE = /^- Follow a running delegate's `next`\..*$/m;

export const withRunnerInstructions = (sections: ReadonlyArray<string>): ReadonlyArray<string> =>
  sections.map((section) =>
    section.replace(
      UPSTREAM_FOLLOW_DELEGATE_LINE,
      (line) => `${line}\n${RUNNER_INSTRUCTIONS_LINE}`,
    ),
  );
