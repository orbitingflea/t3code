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
  catalogFailures: 0,
  pendingKey: null as Promise<void> | null,
  pendingDownload: null as Promise<void> | null,
  pendingCatalog: null as Promise<void> | null,
  catalogError: "",
  catalogOverride: null as Partial<SpeechSynthesisCatalog> | null,
  keys: { openai: false, xai: true, elevenlabs: true } as CloudSpeechKeys,
  connected: true,
  canOperate: true,
  connection: { environmentId: "voice-host" },
  playback: { id: null, status: "idle" },
  confirmCalls: 0,
  openRouterOnSignedIn: null as (() => void) | null,
}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => AsyncResult.success({ readAloud: mocks.settings }),
}));
// Its provider logo loads Expo's image module, which this test environment does not run.
vi.mock("./OpenRouterSignIn", () => ({
  OpenRouterSignIn: ({ onSignedIn }: { onSignedIn: () => void }) => {
    mocks.openRouterOnSignedIn = onSignedIn;
    return null;
  },
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    () =>
    async (
      patch:
        | { readAloud: ReadAloudSettings }
        | {
            transform: (c: { readAloud?: ReadAloudSettings }) => { readAloud?: ReadAloudSettings };
          },
    ) => {
      const next =
        "transform" in patch ? patch.transform({ readAloud: mocks.settings ?? undefined }) : patch;
      if (next.readAloud) mocks.settings = next.readAloud;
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
  downloadSpeechSynthesisModel: (_p: unknown, id: string) => `download:${id}`,
  getSpeechSynthesisModels: () => "catalog",
  getCloudSpeechKeys: () => "keys",
  setCloudSpeechKey: (_p: unknown, provider: string, value: string | null) =>
    value === null ? "key" : `saveKey:${provider}`,
}));
// Confirms at once, as if the user accepted every dialog.
vi.mock("../../components/ui/Dialog", () => ({
  confirm: (request: { onConfirm(): void }) => {
    mocks.confirmCalls++;
    request.onConfirm();
  },
}));
vi.mock("../voice-input/voiceDestination", () => ({
  runSpeech: async (operation: string) => {
    if (operation === "catalog") {
      if (mocks.pendingCatalog) await mocks.pendingCatalog;
      if (mocks.catalogFailures > 0) {
        mocks.catalogFailures--;
        throw new Error("catalog load failed");
      }
      return {
        ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
        apiKeyProvider: "xai",
        error: mocks.catalogError,
        ...mocks.catalogOverride,
      };
    }
    if (operation === "keys") return mocks.keys;
    if (operation.startsWith("download:")) {
      if (mocks.pendingDownload) await mocks.pendingDownload;
      const id = operation.slice(9);
      const model = {
        id,
        name: id,
        voices: ["v1"],
        install: { state: "installed" as const, size: 100 },
      };
      return (mocks.catalogOverride = {
        ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
        defaultModel: id,
        models: [model],
      });
    }
    if (mocks.pendingKey) return mocks.pendingKey;
    if (mocks.failures-- > 0) throw new Error("key operation failed");
    if (operation.startsWith("saveKey:")) {
      mocks.keys = { ...mocks.keys, [operation.slice(8)]: true };
    }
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

it.each(["retry", "source change"])("clears a failed key operation after %s", async (action) => {
  mocks.settings = {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "xai",
    environmentId: EnvironmentId.make("voice-host"),
  };
  mocks.failures = 1;
  mocks.pendingKey = null;
  mocks.catalogError = "";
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
    mocks.settings = {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "xai",
      environmentId: EnvironmentId.make("voice-host"),
    };
    mocks.failures = 0;
    mocks.catalogError = "";
    const pending = Promise.withResolvers<void>();
    mocks.pendingKey = pending.promise;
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
  Object.assign(mocks, {
    settings: { ...DEFAULT_READ_ALOUD_SETTINGS },
    failures: 0,
    pendingKey: null,
    catalogError: "",
    catalogOverride: { hostAuthAvailable: false },
    keys: { openai: false, xai: false },
    connected: true,
    canOperate: true,
  });
  await using screen = await mount();
  const pick = async (label: string) => {
    await click(screen.host, "Speech provider");
    await click(screen.host, label);
  };
  const alertText = () => screen.host.querySelector('[role="alert"]')?.textContent;
  const model = (id: string, state: "downloadable" | "installed") => ({
    id,
    name: id,
    voices: ["v1"],
    install: { state, size: 100 },
  });

  await pick(READ_ALOUD_LABELS["openai-realtime"]);
  expect(mocks.settings?.provider).toBe("off");
  expect(alertText()).toContain("No OpenAI");
  const keyInput = screen.host.querySelector<HTMLInputElement>(
    'input[aria-label="Read-aloud API key"]',
  )!;
  await act(async () => {
    keyInput.value = "sk-test";
    keyInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(screen.host, "Save key");
  expect(mocks.settings).toMatchObject({ provider: "openai-realtime" });

  mocks.settings = { ...DEFAULT_READ_ALOUD_SETTINGS };
  mocks.keys = { openai: false, xai: false };
  await pick(READ_ALOUD_LABELS["google-chirp"]);
  expect(mocks.settings?.provider).toBe("off");
  expect(alertText()).toContain("Google Cloud");

  mocks.connected = false;
  await pick(READ_ALOUD_LABELS["openai-realtime"]);
  expect(alertText()).toContain("Connect to Voice host");

  mocks.connected = true;
  mocks.catalogOverride = { defaultModel: "kokoro", models: [model("kokoro", "downloadable")] };
  await pick("Voice host");
  expect(mocks.settings?.provider).toBe("off");
  expect(alertText()).toContain("Download a local speech model");
  const pendingDl = Promise.withResolvers<void>();
  mocks.pendingDownload = pendingDl.promise;
  await click(screen.host, "Download kokoro");
  await pick("Off");
  await act(async () => {
    pendingDl.resolve();
    await pendingDl.promise;
  });
  expect(mocks.settings?.provider).toBe("off");

  mocks.pendingDownload = null;
  mocks.catalogOverride = { defaultModel: "kokoro", models: [model("kokoro", "downloadable")] };
  await pick("Voice host");
  await click(screen.host, "Download kokoro");
  expect(mocks.settings).toMatchObject({ provider: "local", model: "kokoro" });

  mocks.settings = { ...DEFAULT_READ_ALOUD_SETTINGS };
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

it("clears a setup key draft when switching back to the saved provider or an unavailable provider", async () => {
  Object.assign(mocks, {
    settings: {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "xai",
      environmentId: EnvironmentId.make("voice-host"),
    },
    failures: 0,
    pendingKey: null,
    pendingDownload: null,
    catalogError: "",
    catalogOverride: { hostAuthAvailable: false },
    keys: { openai: false, xai: true },
    connected: true,
    canOperate: true,
  });
  await using screen = await mount();
  const pick = async (label: string) => {
    await click(screen.host, "Speech provider");
    await click(screen.host, label);
  };
  const draft = () =>
    screen.host.querySelector<HTMLInputElement>('input[aria-label="Read-aloud API key"]')!;
  const enter = async (value: string) =>
    act(async () => {
      draft().value = value;
      draft().dispatchEvent(new Event("input", { bubbles: true }));
    });
  const saveButton = () =>
    [...screen.host.querySelectorAll("button")].find((entry) => entry.textContent === "Save key")!;

  await pick(READ_ALOUD_LABELS["openai-realtime"]);
  await enter("sk-openai-secret");
  await pick(READ_ALOUD_LABELS.xai);
  expect(draft().value).toBe("");
  expect(saveButton().disabled).toBe(true);

  await pick(READ_ALOUD_LABELS["openai-realtime"]);
  await enter("sk-openai-secret");
  await pick(READ_ALOUD_LABELS["google-chirp"]);
  expect(screen.host.querySelector('[role="alert"]')?.textContent).toContain("Google Cloud");
  expect(draft().value).toBe("");
  expect(saveButton().disabled).toBe(true);
});

it("ignores stale OpenRouter sign-in completions after switching away or unmounting", async () => {
  Object.assign(mocks, {
    settings: {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "xai",
      environmentId: EnvironmentId.make("voice-host"),
    },
    failures: 0,
    pendingKey: null,
    pendingDownload: null,
    catalogError: "",
    catalogOverride: { hostAuthAvailable: false },
    keys: { openai: false, openrouter: false, xai: true },
    connected: true,
    canOperate: true,
    confirmCalls: 0,
    openRouterOnSignedIn: null,
  });
  await using screen = await mount();
  const pick = async (label: string) => {
    await click(screen.host, "Speech provider");
    await click(screen.host, label);
  };

  await pick(READ_ALOUD_LABELS.openrouter);
  const staleOff = mocks.openRouterOnSignedIn!;
  expect(staleOff).toBeTypeOf("function");
  await pick("Off");
  mocks.keys = { ...mocks.keys, openrouter: true };
  await act(async () => {
    staleOff();
  });
  expect(mocks.confirmCalls).toBe(0);
  expect(mocks.settings?.provider).toBe("off");

  mocks.keys = { openai: false, openrouter: false, xai: true };
  mocks.settings = {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "xai",
    environmentId: EnvironmentId.make("voice-host"),
  };
  await pick(READ_ALOUD_LABELS.openrouter);
  const staleReselect = mocks.openRouterOnSignedIn!;
  await pick(READ_ALOUD_LABELS.xai);
  mocks.keys = { ...mocks.keys, openrouter: true };
  await act(async () => {
    staleReselect();
  });
  expect(mocks.confirmCalls).toBe(0);
  expect(mocks.settings?.provider).toBe("xai");

  mocks.keys = { openai: false, openrouter: false, xai: true };
  await pick(READ_ALOUD_LABELS.openrouter);
  const activeSignIn = mocks.openRouterOnSignedIn!;
  mocks.keys = { ...mocks.keys, openrouter: true };
  await act(async () => {
    activeSignIn();
  });
  expect(mocks.confirmCalls).toBe(1);
  expect(mocks.settings).toMatchObject({ provider: "openrouter" });

  let staleUnmount!: () => void;
  mocks.keys = { openai: false, openrouter: false, xai: true };
  mocks.settings = { ...DEFAULT_READ_ALOUD_SETTINGS };
  mocks.confirmCalls = 0;
  {
    await using transient = await mount();
    await click(transient.host, "Speech provider");
    await click(transient.host, READ_ALOUD_LABELS.openrouter);
    staleUnmount = mocks.openRouterOnSignedIn!;
  }
  mocks.keys = { ...mocks.keys, openrouter: true };
  await act(async () => {
    staleUnmount();
  });
  expect(mocks.confirmCalls).toBe(0);
  expect(mocks.settings?.provider).toBe("off");
});

it("keeps the last model list, error alert, and polling across failed reloads during download", async () => {
  vi.useFakeTimers();
  try {
    Object.assign(mocks, {
      settings: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider: "local",
        environmentId: EnvironmentId.make("voice-host"),
        model: "kokoro",
      },
      failures: 0,
      catalogFailures: 0,
      pendingKey: null,
      pendingDownload: null,
      pendingCatalog: null,
      catalogError: "",
      catalogOverride: {
        defaultModel: "kokoro",
        models: [
          {
            id: "kokoro",
            name: "Kokoro",
            voices: ["v1"],
            install: { state: "downloading", downloaded: 25, size: 100 },
          },
        ],
      },
      connected: true,
      canOperate: true,
    });
    await using screen = await mount();
    const buttons = () => [...screen.host.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons()).toContain("Cancel Kokoro download");
    expect(screen.host.querySelector('[role="alert"]')).toBeNull();

    mocks.catalogFailures = 2;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    const alert = screen.host.querySelector('[role="alert"]');
    expect(buttons()).toContain("Cancel Kokoro download");
    expect(alert?.textContent).toContain("Could not load speech models");

    const pendingReload = Promise.withResolvers<void>();
    mocks.pendingCatalog = pendingReload.promise;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.host.querySelector('[role="alert"]')).toBe(alert);
    expect(alert?.textContent).toContain("Could not load speech models");

    mocks.pendingCatalog = null;
    await act(async () => {
      pendingReload.resolve();
      await pendingReload.promise;
    });
    expect(buttons()).toContain("Cancel Kokoro download");
    expect(screen.host.querySelector('[role="alert"]')).toBe(alert);

    mocks.catalogOverride = {
      defaultModel: "kokoro",
      models: [
        {
          id: "kokoro",
          name: "Kokoro",
          voices: ["v1"],
          install: { state: "installed", size: 100 },
        },
      ],
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(buttons()).toContain("Remove Kokoro");
    expect(screen.host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    mocks.catalogFailures = 0;
    mocks.pendingCatalog = null;
    vi.useRealTimers();
  }
});

it("shows the managed-policy error instead of a missing-key prompt when policy blocks OpenAI speech", async () => {
  const pendingCatalog = Promise.withResolvers<void>();
  Object.assign(mocks, {
    settings: {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "openai-realtime",
      environmentId: EnvironmentId.make("voice-host"),
    },
    failures: 0,
    pendingKey: null,
    pendingDownload: null,
    pendingCatalog: pendingCatalog.promise,
    catalogError: "OpenAI speech credentials are blocked by this environment's managed policy.",
    catalogOverride: {
      apiKeyProvider: "openai",
      hostAuthAvailable: false,
      errorReason: "policy-blocked",
    },
    keys: { openai: false, xai: false },
    connected: true,
    canOperate: true,
  });
  try {
    await using screen = await mount();
    expect(screen.host.querySelector('input[aria-label="Read-aloud API key"]')).toBeNull();
    await act(async () => {
      pendingCatalog.resolve();
      await pendingCatalog.promise;
    });
    const alertText = screen.host.querySelector('[role="alert"]')?.textContent ?? "";
    expect(alertText).toContain("managed policy");
    expect(alertText).not.toContain("Add one under Speech API key");
    expect(screen.host.querySelector('input[aria-label="Read-aloud API key"]')).toBeNull();
  } finally {
    mocks.pendingCatalog = null;
  }
});
