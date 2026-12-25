import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";

// The Go client's transport timeout. The next protobuf field can follow with no separator.
const DEADLINE_EXCEEDED = /\brequest failed: context deadline exceeded/;

export function antigravityTransportTimeoutFailure(
  text: string,
): OrchestrationV2ProviderFailure | undefined {
  if (!DEADLINE_EXCEEDED.test(text)) return undefined;
  return makeProviderFailure({
    class: "provider_error",
    message: "Antigravity timed out waiting for a response from the model.",
    code: "DEADLINE_EXCEEDED",
    retryable: true,
  });
}
