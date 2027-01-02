# Subagents and delegation

For parallel edits, ask the agent to delegate each task in a separate Git worktree. **Uncommitted edits stay behind.** Without isolation, agents can edit the same files.

- **Same project**. The worktree starts at the parent thread's commit. Commit any required edits first.
- **Another project on the same machine**. The task runs in that project's folder, or in a worktree from its default branch. Moving the parent to another project leaves the task where it is. Deleting the parent or removing its project also deletes the task.
- **[Linked machine](./remote-access.md#link-another-environment)**. The worktree uses the target project's remote default branch when available. If it needs changes from your feature branch, give the agent a patch or a commit it can fetch.

Use `@` to suggest another model. A delegated agent can't exceed the parent's [permissions](./permission-modes.md).

Expand the work duration or tap the mobile agent count. Open a delegated thread to send instructions or approve work. Provider-native agents are read-only here. Message their parent instead.

Stopping the parent also stops delegated work. Finish or cancel it before archiving. Ask the parent to [watch PRs](./source-control.md#linked-pull-requests-and-watching).

## Several agents in one chat

Ask the agent to add another agent to the chat when you want to follow unrelated work in one window. Each one has its own thread and context and writes to you in the same chat. Ask the agent to remove one when its work is done.

- New agents start in the same checkout. For parallel edits, ask for a separate worktree.
- By default only the first agent wakes for your messages. Ask for an agent that also receives them if you want it to. The others see what you wrote before they next speak.
- Their threads are in the **Hidden** list. One that needs your approval or an answer moves to the main list until you respond.
- Stop stops all of them. Editing an earlier message removes agents added after it and restarts the others from that point.
