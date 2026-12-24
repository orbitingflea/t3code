import { describe, expect, it } from "@effect/vitest";

import { resolveDefaultCliReleaseRepository } from "./cliReleaseRepository.ts";

describe("resolveDefaultCliReleaseRepository", () => {
  it("falls back to the default upstream repository when unset or invalid", () => {
    expect(resolveDefaultCliReleaseRepository(undefined)).toBe("pingdotgg/t3code");
    expect(resolveDefaultCliReleaseRepository("")).toBe("pingdotgg/t3code");
    expect(resolveDefaultCliReleaseRepository("../bad")).toBe("pingdotgg/t3code");
  });

  it("uses a valid fork repository slug when configured", () => {
    expect(resolveDefaultCliReleaseRepository(" acme/t3code ")).toBe("acme/t3code");
  });
});
