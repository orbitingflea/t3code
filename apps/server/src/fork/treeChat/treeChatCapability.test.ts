import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  isTreeChatPanelEnvEnabled,
  parseTreeChatPanelEnabled,
  TREE_CHAT_PANEL_ENV,
  treeChatPanelCapabilities,
} from "./treeChatCapability.ts";

it.each([
  { raw: undefined, expected: false },
  { raw: "", expected: false },
  { raw: "0", expected: false },
  { raw: "false", expected: false },
  { raw: "yes", expected: false },
  { raw: "on", expected: false },
  { raw: "1", expected: true },
  { raw: " 1 ", expected: true },
  { raw: "true", expected: true },
  { raw: "TRUE", expected: true },
  { raw: " True ", expected: true },
])("parseTreeChatPanelEnabled($raw) === $expected", ({ raw, expected }) => {
  expect(parseTreeChatPanelEnabled(raw)).toBe(expected);
  expect(isTreeChatPanelEnvEnabled(raw === undefined ? {} : { [TREE_CHAT_PANEL_ENV]: raw })).toBe(
    expected,
  );
});

it.effect("advertises treeChatPanel capability only when T3CODE_TREE_CHAT_PANEL is 1 or true", () =>
  Effect.gen(function* () {
    const capabilities = (environment: NodeJS.ProcessEnv) =>
      treeChatPanelCapabilities().pipe(Effect.provideService(HostProcess.Environment, environment));

    expect(yield* capabilities({})).toEqual({});
    expect(yield* capabilities({ [TREE_CHAT_PANEL_ENV]: "0" })).toEqual({});
    expect(yield* capabilities({ [TREE_CHAT_PANEL_ENV]: "nope" })).toEqual({});
    expect(yield* capabilities({ [TREE_CHAT_PANEL_ENV]: "1" })).toEqual({ treeChatPanel: true });
    expect(yield* capabilities({ [TREE_CHAT_PANEL_ENV]: "true" })).toEqual({
      treeChatPanel: true,
    });
  }),
);
