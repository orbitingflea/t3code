import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ClientSettingsSchema } from "../settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);

describe("ClientSettings math rendering", () => {
  it("turns math on by default and preserves its preference through persistence", () => {
    expect(decodeClientSettings({}).mathRenderingEnabled).toBe(true);
    for (const mathRenderingEnabled of [true, false]) {
      const preference = { mathRenderingEnabled };
      expect(encodeClientSettings(decodeClientSettings(preference))).toMatchObject(preference);
    }
    expect(() => decodeClientSettings({ mathRenderingEnabled: "yes" })).toThrow();
  });
});
