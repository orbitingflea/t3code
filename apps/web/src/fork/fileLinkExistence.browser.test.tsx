import { RegistryContext } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FilesystemEntryMetadata } from "@t3tools/contracts/filesystem";
import type { ProjectSearchEntriesResult } from "@t3tools/contracts/project";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";

type MetadataResult = AsyncResult.AsyncResult<FilesystemEntryMetadata | null, unknown>;
type SearchResult = AsyncResult.AsyncResult<ProjectSearchEntriesResult, unknown>;

const harness = vi.hoisted(() => {
  const connectionAtoms = new Map<string, Atom.Writable<AsyncResult.AsyncResult<unknown>>>();
  const metadataAtoms = new Map<string, Atom.Writable<MetadataResult>>();
  const searchAtoms = new Map<string, Atom.Writable<SearchResult>>();
  const scopeByEnv = new Map<string, boolean>();
  const homeByEnv = new Map<string, string>();
  const invalidatedCalls: Array<{ environmentId: string; paths: ReadonlyArray<string> }> = [];
  const searchRefreshes: Array<{ environmentId: string; cwd: string; query: string }> = [];
  let registry: AtomRegistry.AtomRegistry | null = null;

  return {
    connectionAtoms,
    metadataAtoms,
    searchAtoms,
    scopeByEnv,
    homeByEnv,
    invalidatedCalls,
    searchRefreshes,
    getRegistry: () => registry,
    setRegistry: (next: AtomRegistry.AtomRegistry | null) => {
      registry = next;
    },
  };
});

vi.mock(import("../connection/catalog"), async (original) => {
  const actual = await original();
  const { AsyncResult: AR, Atom: A } = await import("effect/reactivity");
  const { AVAILABLE_CONNECTION_STATE: AVAILABLE } =
    await import("@t3tools/client-runtime/connection");
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      stateAtom: ((environmentId: EnvironmentId) => {
        let atom = harness.connectionAtoms.get(environmentId);
        if (!atom) {
          atom = A.make(AR.success(AVAILABLE) as AsyncResult.AsyncResult<unknown>);
          harness.connectionAtoms.set(environmentId, atom);
        }
        return atom;
      }) as unknown as typeof actual.environmentCatalog.stateAtom,
    },
  };
});

vi.mock(import("../state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentScope: (environmentId: EnvironmentId | null, scope: string) => {
      if (environmentId === null) return false;
      if (scope === AuthFilesystemReadScope) {
        return harness.scopeByEnv.get(environmentId) ?? true;
      }
      return true;
    },
    readEnvironmentScope: (environmentId: EnvironmentId, scope: string) => {
      if (scope === AuthFilesystemReadScope) {
        return harness.scopeByEnv.get(environmentId) ?? true;
      }
      return true;
    },
  };
});

vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom: A } = await import("effect/reactivity");
  const cache = new Map<string, Atom.Atom<unknown>>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: ((environmentId: EnvironmentId | null) => {
        const key = environmentId ?? "";
        let atom = cache.get(key);
        if (!atom) {
          atom = A.make(() => {
            const homeDirectory = environmentId ? harness.homeByEnv.get(environmentId) : undefined;
            return homeDirectory === undefined
              ? null
              : {
                  homeDirectory,
                  availableEditors: [],
                  environment: {
                    capabilities: { issues: false },
                    platform: { os: "linux" },
                  },
                };
          });
          cache.set(key, atom);
        }
        return atom;
      }) as unknown as typeof actual.serverEnvironment.configValueAtom,
    },
  };
});

vi.mock(import("../state/projects"), async (original) => {
  const actual = await original();
  const { AsyncResult: AR, Atom: A } = await import("effect/reactivity");
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      fileMetadata: (({
        environmentId,
        input,
      }: {
        environmentId: EnvironmentId;
        input: { path: string };
      }) => {
        const key = `${environmentId}\u0000${input.path}`;
        let atom = harness.metadataAtoms.get(key);
        if (!atom) {
          atom = A.make<MetadataResult>(AR.initial(true));
          harness.metadataAtoms.set(key, atom);
        }
        return atom;
      }) as unknown as typeof actual.projectEnvironment.fileMetadata,
      searchEntries: (({
        environmentId,
        input,
      }: {
        environmentId: EnvironmentId;
        input: { cwd: string; query: string };
      }) => {
        const key = `${environmentId}\u0000${input.cwd}\u0000${input.query}`;
        let atom = harness.searchAtoms.get(key);
        if (!atom) {
          atom = A.make<SearchResult>(AR.initial(true));
          harness.searchAtoms.set(key, atom);
        }
        return atom;
      }) as unknown as typeof actual.projectEnvironment.searchEntries,
    },
  };
});

vi.mock(import("../state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: ((command: { label?: string }) => {
      if (command.label === "environment-data:filesystem:invalidate-metadata") {
        return async (payload: { environmentId: EnvironmentId; input: { paths: string[] } }) => {
          harness.invalidatedCalls.push({
            environmentId: payload.environmentId,
            paths: [...payload.input.paths],
          });
          return AsyncResult.success(undefined);
        };
      }
      return async () => AsyncResult.success(undefined);
    }) as unknown as typeof actual.useAtomCommand,
  };
});

vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomRefresh: ((atom: unknown) => {
      const inner = actual.useAtomRefresh(atom as never);
      return () => {
        for (const [key, candidate] of harness.searchAtoms.entries()) {
          if (candidate === atom) {
            const [environmentId = "", cwd = "", query = ""] = key.split("\u0000");
            harness.searchRefreshes.push({ environmentId, cwd, query });
          }
        }
        inner();
      };
    }) as unknown as typeof actual.useAtomRefresh,
  };
});

import ChatMarkdown from "../components/ChatMarkdown";
import { WorkspaceMutationIdContext } from "../components/chat/ChatMarkdownMedia";

const ENV_ID = EnvironmentId.make("env-verify-links");
const THREAD_REF = {
  environmentId: ENV_ID,
  threadId: ThreadId.make("thread-verify-links"),
};

function setupHarness(options?: {
  phase?: "connected" | "offline" | "available";
  canRead?: boolean;
  homeDirectory?: string;
}) {
  const registry = AtomRegistry.make();
  harness.setRegistry(registry);
  harness.connectionAtoms.clear();
  harness.metadataAtoms.clear();
  harness.searchAtoms.clear();
  harness.scopeByEnv.clear();
  harness.homeByEnv.clear();
  harness.invalidatedCalls.length = 0;
  harness.searchRefreshes.length = 0;

  const phase = options?.phase ?? "connected";
  const connectionAtom = Atom.make(
    AsyncResult.success({
      ...AVAILABLE_CONNECTION_STATE,
      phase,
    }) as AsyncResult.AsyncResult<unknown>,
  );
  harness.connectionAtoms.set(ENV_ID, connectionAtom);
  harness.scopeByEnv.set(ENV_ID, options?.canRead ?? true);
  if (options?.homeDirectory) {
    harness.homeByEnv.set(ENV_ID, options.homeDirectory);
  }

  return {
    registry,
    setMetadata(path: string, value: MetadataResult) {
      const key = `${ENV_ID}\u0000${path}`;
      let atom = harness.metadataAtoms.get(key);
      if (!atom) {
        atom = Atom.make<MetadataResult>(value);
        harness.metadataAtoms.set(key, atom);
      } else {
        registry.set(atom, value);
      }
    },
    setSearch(cwd: string, query: string, value: SearchResult) {
      const key = `${ENV_ID}\u0000${cwd}\u0000${query}`;
      let atom = harness.searchAtoms.get(key);
      if (!atom) {
        atom = Atom.make<SearchResult>(value);
        harness.searchAtoms.set(key, atom);
      } else {
        registry.set(atom, value);
      }
    },
    setConnectionPhase(nextPhase: "connected" | "offline" | "available") {
      registry.set(
        connectionAtom,
        AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: nextPhase }),
      );
    },
    [Symbol.dispose]() {
      registry.dispose();
      harness.setRegistry(null);
    },
  };
}

function renderWithRegistry(registry: AtomRegistry.AtomRegistry, ui: ReactNode) {
  return render(<RegistryContext value={registry}>{ui}</RegistryContext>);
}

describe("VerifiedFileLink in ChatMarkdown", () => {
  it("renders plain text and inline code while checking and when missing, and chips only when targets exist", async () => {
    using env = setupHarness();
    const text = [
      "Existing code `src/exists.ts` and missing code `src/missing.ts`.",
      "Existing link [guide](docs/guide.md), missing link [phantom](docs/missing.md), existing dir [src](./src).",
      "Bare paths /tmp/existing-prose.txt and /tmp/missing-prose.txt in prose.",
      "Missing absolute `/tmp/nope.txt` and missing non-media ![report](docs/missing.pdf).",
    ].join("\n\n");

    await using screen = await renderWithRegistry(
      env.registry,
      <ChatMarkdown cwd="/workspace" threadRef={THREAD_REF} text={text} />,
    );

    // While metadata is still initial ("checking"), no file link chip should flash.
    expect(screen.container.querySelectorAll(".chat-markdown-file-link")).toHaveLength(0);
    expect(
      Array.from(screen.container.querySelectorAll("code")).map((el) => el.textContent),
    ).toEqual(["src/exists.ts", "src/missing.ts", "/tmp/nope.txt"]);
    expect(screen.container.querySelectorAll("a")).toHaveLength(0);
    expect(screen.container.textContent).toContain("guide");
    expect(screen.container.textContent).toContain("phantom");
    expect(screen.container.textContent).toContain("/tmp/missing-prose.txt");
    expect(screen.container.textContent).toContain("report");

    // Resolve literal stats: 4 exist, 5 miss.
    await act(async () => {
      env.setMetadata(
        "/workspace/src/exists.ts",
        AsyncResult.success({ kind: "file", byteLength: 12 }),
      );
      env.setMetadata("/workspace/src/missing.ts", AsyncResult.success(null));
      env.setMetadata(
        "/workspace/docs/guide.md",
        AsyncResult.success({ kind: "file", byteLength: 20 }),
      );
      env.setMetadata("/workspace/docs/missing.md", AsyncResult.success(null));
      env.setMetadata("/workspace/src", AsyncResult.success({ kind: "directory" }));
      env.setMetadata(
        "/tmp/existing-prose.txt",
        AsyncResult.success({ kind: "file", byteLength: 8 }),
      );
      env.setMetadata("/tmp/missing-prose.txt", AsyncResult.success(null));
      env.setMetadata("/tmp/nope.txt", AsyncResult.success(null));
      env.setMetadata("/workspace/docs/missing.pdf", AsyncResult.success(null));
      env.setSearch(
        "/workspace",
        "src/missing.ts",
        AsyncResult.success({ entries: [], truncated: false }),
      );
      env.setSearch(
        "/workspace",
        "docs/missing.md",
        AsyncResult.success({ entries: [], truncated: false }),
      );
      env.setSearch(
        "/workspace",
        "docs/missing.pdf",
        AsyncResult.success({ entries: [], truncated: false }),
      );
    });

    const linkHrefs = Array.from(
      screen.container.querySelectorAll<HTMLAnchorElement>("a[href]"),
    ).map((el) => el.getAttribute("href"));
    expect(linkHrefs).toEqual([
      "/workspace/src/exists.ts",
      "/workspace/docs/guide.md",
      "/workspace/src",
      "/tmp/existing-prose.txt",
    ]);
    const chipHrefs = Array.from(
      screen.container.querySelectorAll<HTMLAnchorElement>("a.chat-markdown-file-link"),
    ).map((el) => el.getAttribute("href"));
    expect(chipHrefs).toEqual([
      "/workspace/src/exists.ts",
      "/workspace/src",
      "/tmp/existing-prose.txt",
    ]);

    // Missing inline code stays <code>, missing markdown links and bare prose paths stay plain text without anchors.
    expect(
      Array.from(screen.container.querySelectorAll("code")).map((el) => el.textContent),
    ).toEqual(["src/missing.ts", "/tmp/nope.txt"]);
    expect(screen.container.textContent).toContain("phantom");
    expect(screen.container.textContent).toContain("/tmp/missing-prose.txt");
    expect(screen.container.textContent).toContain("report");
    expect(screen.container.querySelector('a[href*="missing"]')).toBeNull();
    // Missing bare prose paths do not fabricate markdown link copy attributes.
    const missingProseSpan = Array.from(screen.container.querySelectorAll("span")).find(
      (el) => el.textContent === "/tmp/missing-prose.txt",
    );
    expect(missingProseSpan?.getAttribute("data-markdown-copy")).toBeNull();
    // Missing explicit markdown links retain their authored markdown source for copy.
    const missingLinkSpan = Array.from(screen.container.querySelectorAll("span")).find(
      (el) => el.textContent === "phantom",
    );
    expect(missingLinkSpan?.getAttribute("data-markdown-copy")).toBe("[phantom](docs/missing.md)");
  });

  it("upgrades bare relative paths via workspace search fallback after literal stat misses", async () => {
    using env = setupHarness();
    const text =
      "Check [ChatMarkdown.tsx](ChatMarkdown.tsx), `ChatMarkdown.tsx:10`, [GhostFile.tsx](GhostFile.tsx), and `GhostFile.tsx:10`.";

    await using screen = await renderWithRegistry(
      env.registry,
      <ChatMarkdown cwd="/workspace" threadRef={THREAD_REF} text={text} />,
    );

    expect(screen.container.querySelectorAll(".chat-markdown-file-link")).toHaveLength(0);

    // Literal stats miss at workspace root.
    await act(async () => {
      env.setMetadata("/workspace/ChatMarkdown.tsx", AsyncResult.success(null));
      env.setMetadata("/workspace/GhostFile.tsx", AsyncResult.success(null));
    });

    // Still checking fallback search: no chip flash.
    expect(screen.container.querySelectorAll(".chat-markdown-file-link")).toHaveLength(0);

    await act(async () => {
      env.setSearch(
        "/workspace",
        "ChatMarkdown.tsx",
        AsyncResult.success({
          entries: [{ path: "apps/web/src/components/ChatMarkdown.tsx", kind: "file" }],
          truncated: false,
        }),
      );
      env.setSearch(
        "/workspace",
        "GhostFile.tsx",
        AsyncResult.success({ entries: [], truncated: false }),
      );
    });

    const chips = Array.from(
      screen.container.querySelectorAll<HTMLAnchorElement>("a.chat-markdown-file-link"),
    );
    expect(chips.map((chip) => chip.getAttribute("href"))).toEqual([
      "/workspace/ChatMarkdown.tsx",
      "/workspace/ChatMarkdown.tsx:10",
    ]);
    expect(
      Array.from(screen.container.querySelectorAll("code")).map((el) => el.textContent),
    ).toEqual(["GhostFile.tsx:10"]);
    expect(screen.container.textContent).toContain("GhostFile.tsx");
    expect(screen.container.querySelector('a[href*="GhostFile"]')).toBeNull();
  });

  it("keeps standard file link chips when disconnected, lacking filesystem read scope, or on metadata failure", async () => {
    {
      using offline = setupHarness({ phase: "offline" });
      await using screen = await renderWithRegistry(
        offline.registry,
        <ChatMarkdown cwd="/workspace" threadRef={THREAD_REF} text="See `src/offline.ts`." />,
      );
      expect(screen.container.querySelectorAll("a.chat-markdown-file-link")).toHaveLength(1);
    }

    {
      using denied = setupHarness({ phase: "connected", canRead: false });
      await using screen = await renderWithRegistry(
        denied.registry,
        <ChatMarkdown cwd="/workspace" threadRef={THREAD_REF} text="See `src/denied.ts`." />,
      );
      expect(screen.container.querySelectorAll("a.chat-markdown-file-link")).toHaveLength(1);
    }

    {
      using errored = setupHarness({ phase: "connected", canRead: true });
      errored.setMetadata(
        "/workspace/src/failed.ts",
        AsyncResult.failure(Cause.fail(new Error("rpc error"))),
      );
      await using screen = await renderWithRegistry(
        errored.registry,
        <ChatMarkdown cwd="/workspace" threadRef={THREAD_REF} text="See `src/failed.ts`." />,
      );
      expect(screen.container.querySelectorAll("a.chat-markdown-file-link")).toHaveLength(1);
    }
  });

  it("invalidates only missing paths when workspaceMutationId advances via prop or context", async () => {
    using env = setupHarness();
    env.setMetadata(
      "/workspace/src/already.ts",
      AsyncResult.success({ kind: "file", byteLength: 5 }),
    );
    env.setMetadata("/workspace/src/created.ts", AsyncResult.success(null));
    env.setSearch(
      "/workspace",
      "src/created.ts",
      AsyncResult.success({ entries: [], truncated: false }),
    );

    const text = "Compare `src/already.ts` and `src/created.ts`.";

    await using screen = await renderWithRegistry(
      env.registry,
      <WorkspaceMutationIdContext value="rev-1">
        <ChatMarkdown cwd="/workspace" threadRef={THREAD_REF} text={text} />
      </WorkspaceMutationIdContext>,
    );

    expect(screen.container.querySelectorAll("a.chat-markdown-file-link")).toHaveLength(1);
    expect(harness.invalidatedCalls).toHaveLength(0);

    // Advance workspaceMutationId through context: only the missing path is invalidated and its search refreshed.
    await screen.rerender(
      <RegistryContext value={env.registry}>
        <WorkspaceMutationIdContext value="rev-2">
          <ChatMarkdown cwd="/workspace" threadRef={THREAD_REF} text={text} />
        </WorkspaceMutationIdContext>
      </RegistryContext>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(harness.invalidatedCalls).toEqual([
      { environmentId: ENV_ID, paths: ["/workspace/src/created.ts"] },
    ]);
    expect(harness.searchRefreshes).toEqual([
      { environmentId: ENV_ID, cwd: "/workspace", query: "src/created.ts" },
    ]);

    // Once the newly created file exists, it upgrades from <code> to a clickable chip.
    await act(async () => {
      env.setMetadata(
        "/workspace/src/created.ts",
        AsyncResult.success({ kind: "file", byteLength: 42 }),
      );
    });

    const chipHrefs = Array.from(
      screen.container.querySelectorAll<HTMLAnchorElement>("a.chat-markdown-file-link"),
    ).map((el) => el.getAttribute("href"));
    expect(chipHrefs).toEqual(["/workspace/src/already.ts", "/workspace/src/created.ts"]);
    expect(screen.container.querySelectorAll("code")).toHaveLength(0);
  });

  it("verifies host file links under the home folder and keeps relative links plain without a workspace", async () => {
    using env = setupHarness({ homeDirectory: "/home/dev" });
    env.setMetadata("/home/dev/exists.md", AsyncResult.success({ kind: "file", byteLength: 10 }));
    env.setMetadata("/home/dev/missing.md", AsyncResult.success(null));
    env.setMetadata("/README.md", AsyncResult.success(null));
    env.setMetadata("/home/dev/exists.ts", AsyncResult.success({ kind: "file", byteLength: 10 }));
    env.setMetadata("/home/dev/missing.ts", AsyncResult.success(null));

    const markdown =
      "See [notes](~/exists.md), [missing notes](~/missing.md), `~/exists.ts`, `~/missing.ts`, and [readme](README.md).";

    await using screen = await renderWithRegistry(
      env.registry,
      <ChatMarkdown text={markdown} cwd={undefined} imageBaseDir="/" threadRef={THREAD_REF} />,
    );

    const linkHrefs = Array.from(
      screen.container.querySelectorAll<HTMLAnchorElement>("a[href]"),
    ).map((el) => el.getAttribute("href"));
    expect(linkHrefs).toEqual(["/home/dev/exists.md", "/home/dev/exists.ts"]);

    // Missing markdown link stays plain text; missing inline code keeps original ~/ path in <code>.
    expect(screen.container.textContent).toContain("missing notes");
    expect(screen.container.textContent).toContain("readme");
    expect(screen.container.querySelector('a[href*="missing"]')).toBeNull();
    expect(
      Array.from(screen.container.querySelectorAll("code")).map((el) => el.textContent),
    ).toEqual(["~/missing.ts"]);
  });
});
