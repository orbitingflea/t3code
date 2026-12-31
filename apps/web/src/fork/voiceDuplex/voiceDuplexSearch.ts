import {
  VOICE_DUPLEX_MODEL_TITLE,
  VOICE_DUPLEX_SWITCHES,
} from "@t3tools/shared/fork/voiceDuplexSettings";

import type { SettingsSearchItem } from "../../components/settings/settingsSearch";

const VOICE_DUPLEX_SEARCH = {
  to: "/settings/voice",
  scope: "environment-defaults",
  searchTerms: ["voice duplex two agents slow quick reply speaking interrupt second"],
} as const;

export const VOICE_DUPLEX_SEARCH_ITEMS = [
  { id: "voice-duplex-fast-model", title: VOICE_DUPLEX_MODEL_TITLE, ...VOICE_DUPLEX_SEARCH },
  ...VOICE_DUPLEX_SWITCHES.map(({ id, title }) => ({ id, title, ...VOICE_DUPLEX_SEARCH })),
] as const satisfies ReadonlyArray<SettingsSearchItem>;
