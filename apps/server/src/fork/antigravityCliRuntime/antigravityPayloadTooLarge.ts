import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";

const REQUEST_FAILED_413 = /request failed \(code 413\):/;

export function antigravityPayloadTooLargeOutcome(
  text: string,
  httpStatus: string | undefined,
):
  | {
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "broken";
    }
  | undefined {
  if (httpStatus !== undefined ? httpStatus !== "413" : !REQUEST_FAILED_413.test(text)) {
    return undefined;
  }
  return {
    failure: makeProviderFailure({
      class: "provider_error",
      message:
        "Antigravity's saved conversation grew larger than the server allows. The next message starts a fresh Antigravity session with this thread's context.",
      code: "PAYLOAD_TOO_LARGE",
      retryable: true,
    }),
    threadDisposition: "broken",
  };
}
