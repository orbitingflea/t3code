import type { SpokenCallError } from "@t3tools/contracts/fork/spokenCall";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";

export const mapSpokenCallError = (error: SpokenCallError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "empty_text" ||
      error.code === "already_speaking" ||
      error.code === "unread_user_message" ||
      error.code === "unread_agent_speech" ||
      error.code === "user_speaking" ||
      error.code === "no_active_call"
        ? "invalid_request"
        : "orchestration_error",
    message: error.message,
  });
