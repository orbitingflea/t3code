import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  READ_ALOUD_LABELS,
  type ReadAloudSettings,
  type SpeechSynthesisCatalog,
} from "@t3tools/contracts/readAloud";
import type { CloudSpeechKeys } from "@t3tools/contracts/speech";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Option from "effect/Option";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ReadAloudSection } from "./ReadAloudSection";

const mocks = vi.hoisted(() => ({
  settings: null as ReadAloudSettings | null,
  failures: 0,
  pendingKey: null as Promise<void> | null,
  catalogError: "",
  catalogOverride: null as Partial<SpeechSynthesisCatalog> | null,
  keys: { openai: false, xai: true, elevenlabs: true } as CloudSpeechKeys,
  connected: true,
  canOperate: true,
  connection: { environmentId: "voice-host" },
  playback: { id: null, status: "idle" },
}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => AsyncResult.success({ readAloud: mocks.settings }),
}));
// Its provider logo loads Expo's image module, which this test environment does not run.
vi.mock("./OpenRouterSignIn", () => ({ OpenRouterSignIn: () => null }));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async (patch: { readAloud: ReadAloudSettings }) => {
    mocks.settings = patch.readAloud;
  },
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [{ environmentId: "voice-host", label: "Voice host" }] }),
}));
vi.mock("../../state/session", () => ({
  environmentSession: {
    preparedConnectionValueAtom: () =>
      Atom.make(mocks.connected ? Option.some(mocks.connection) : Option.none()),
  },
  readEnvironmentScope: () => mocks.canOperate,
  useEnvironmentScope: () => mocks.canOperate,
  usePreparedConnection: () => (mocks.connected ? Option.some(mocks.connection) : Option.none()),
}));
vi.mock("react-native", () => ({
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  ScrollView: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  TextInput: ({
    value,
    onChangeText,
    accessibilityLabel,
  }: {
    value: string;
    onChangeText(value: string): void;
    accessibilityLabel: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onInput={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("expo-speech", () => ({ getAvailableVoicesAsync: async () => [] }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityRole,
  }: {
    children?: ReactNode;
    accessibilityRole?: "alert";
  }) => <p role={accessibilityRole}>{children}</p>,
}));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: (props: { children?: ReactNode }) => <section>{props.children}</section>,
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({ label, onPress }: { label: string; onPress(): void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({ label, onPress }: { label: string; onPress(): void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../components/ui/ListToggleRow", () => ({ ListToggleRow: () => null }));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress(): void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../read-aloud/playback", () => ({
  readAloudController: { subscribe: () => () => {}, getSnapshot: () => mocks.playback, stop() {} },
}));
vi.mock("@t3tools/client-runtime/voice-input", () => ({
  getSpeechSynthesisModels: () => "catalog",
  getCloudSpeechKeys: () => "keys",
  setCloudSpeechKey: () => "key",
}));
// Confirms at once, as if the user accepted every dialog.
vi.mock("../../components/ui/Dialog", () => ({
  confirm: (request: { onConfirm(): void }) => request.onConfirm(),
}));
vi.mock("../voice-input/voiceDestination", () => ({
  runSpeech: async (operation: string) => {
    if (operation === "catalog")
      return {
        ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
        apiKeyProvider: "xai",
        error: mocks.catalogError,
        ...mocks.catalogOverride,
      };
    if (operation === "keys") return mocks.keys;
    if (mocks.pendingKey) return mocks.pendingKey;
    if (mocks.failures-- > 0) throw new Error("key operation failed");
  },
}));

async function mount() {
  await using cleanup = new AsyncDisposableStack();
  const reactGlobal = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
  };
  const previous = reactGlobal.IS_REACT_ACT_ENVIRONMENT;
  reactGlobal.IS_REACT_ACT_ENVIRONMENT = true;
  cleanup.defer(() => {
    reactGlobal.IS_REACT_ACT_ENVIRONMENT = previous;
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanup.defer(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      host.remove();
    }
  });
  await act(async () => root.render(<ReadAloudSection />));
  const owned = cleanup.move();
  return {
    host,
    async [Symbol.asyncDispose]() {
      await owned.disposeAsync();
    },
  };
}

async function click(host: HTMLElement, label: string) {
  const button = [...host.querySelectorAll("button")].find((entry) => entry.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

function resetMocks(overrides: Partial<typeof mocks> = {}) {
  Object.assign(mocks, {
    settings: { ...DEFAULT_READ_ALOUD_SETTINGS },
    failures: 0,
    pendingKey: null,
    catalogError: "",
    catalogOverride: null,
    keys: { openai: false, xai: true, elevenlabs: true },
    connected: true,
    canOperate: true,
    ...overrides,
  });
}

it.each(["retry", "source change"])("clears a failed key operation after %s", async (action) => {
  resetMocks({
    settings: {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "xai",
      environmentId: EnvironmentId.make("voice-host"),
    },
    failures: 1,
  });
  await using screen = await mount();
  await click(screen.host, "Remove shared API key");
  expect(screen.host.querySelector('[role="alert"]')?.textContent).toContain("Could not remove");
  if (action === "retry") {
    mocks.catalogError = "Later catalog error";
    await click(screen.host, "Remove shared API key");
  } else {
    await click(screen.host, "Speech provider");
    await click(screen.host, "Off");
  }
  if (action === "retry")
    expect(screen.host.querySelector('[role="alert"]')?.textContent).toBe("Later catalog error");
  else expect(screen.host.querySelector('[role="alert"]')).toBeNull();
});

it.each(["save", "remove"])(
  "ignores stale key %s completions after switching providers",
  async (operation) => {
    const pending = Promise.withResolvers<void>();
    resetMocks({
      settings: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider: "xai",
        environmentId: EnvironmentId.make("voice-host"),
      },
      pendingKey: pending.promise,
    });
    await using screen = await mount();
    const draft = () =>
      screen.host.querySelector<HTMLInputElement>('input[aria-label="Read-aloud API key"]')!;
    const enter = async (value: string) =>
      act(async () => {
        draft().value = value;
        draft().dispatchEvent(new Event("input", { bubbles: true }));
      });
    await enter("original key");
    await click(screen.host, operation === "save" ? "Save key" : "Remove shared API key");
    await click(screen.host, "Speech provider");
    await click(screen.host, READ_ALOUD_LABELS.elevenlabs);
    await enter("new provider draft");
    await act(async () => {
      if (operation === "save") pending.resolve();
      else pending.reject(new Error("old provider failed"));
      await pending.promise.catch(() => {});
    });
    expect(draft().value).toBe("new provider draft");
    expect(screen.host.querySelector('[role="alert"]')).toBeNull();
  },
);

it("gates cloud providers on connection and credentials, and local on installed models", async () => {
  resetMocks({
    catalogOverride: { hostAuthAvailable: false },
    keys: { openai: false, xai: false },
  });
  await using screen = await mount();
  const pick = async (label: string) => {
    await click(screen.host, "Speech provider");
    await click(screen.host, label);
  };
  const model = (id: string, state: "downloadable" | "installed") => ({
    id,
    name: id,
    voices: ["v1"],
    install: { state, size: 100 },
  });

  await pick(READ_ALOUD_LABELS["openai-realtime"]);
  expect(mocks.settings?.provider).toBe("off");
  expect(screen.host.querySelector('[role="alert"]')?.textContent).toContain("No OpenAI");

  await pick(READ_ALOUD_LABELS["google-chirp"]);
  expect(mocks.settings?.provider).toBe("off");
  expect(screen.host.querySelector('[role="alert"]')?.textContent).toContain("Google Cloud");

  mocks.connected = false;
  await pick(READ_ALOUD_LABELS["openai-realtime"]);
  expect(screen.host.querySelector('[role="alert"]')?.textContent).toContain(
    "Connect to Voice host",
  );

  mocks.connected = true;
  mocks.catalogOverride = { defaultModel: "kokoro", models: [model("kokoro", "downloadable")] };
  await pick("Voice host");
  expect(mocks.settings?.provider).toBe("off");
  expect(screen.host.querySelector('[role="alert"]')?.textContent).toContain(
    "Download a local speech model",
  );

  mocks.catalogOverride = {
    defaultModel: "kokoro",
    models: [model("kokoro", "downloadable"), model("supertonic", "installed")],
  };
  await pick("Voice host");
  expect(mocks.settings).toMatchObject({ provider: "local", model: "supertonic" });

  mocks.catalogOverride = { hostAuthAvailable: true };
  await pick(READ_ALOUD_LABELS["google-chirp"]);
  expect(mocks.settings).toMatchObject({
    provider: "google-chirp",
    environmentId: EnvironmentId.make("voice-host"),
  });
});
