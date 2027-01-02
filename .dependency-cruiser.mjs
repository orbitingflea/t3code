/** @type {import('dependency-cruiser').IConfiguration} */
export default {
  forbidden: [
    {
      name: "no-vendored-repos-imports",
      comment: "Never import from vendored reference repositories under .repos/.",
      severity: "error",
      from: {},
      to: {
        path: "(^|/)\\.repos/",
      },
    },
    {
      name: "no-test-packages-in-production",
      comment: "Production source files must not import test-harness packages.",
      severity: "error",
      from: {
        path: "^(apps|packages|infra)/[^/]+/src/",
        pathNot: ["^packages/(provider|source-control)-testing/", "/fake[A-Z][^/]*\\.ts$"],
      },
      to: {
        path: "^packages/(provider|source-control)-testing/",
      },
    },
    {
      name: "no-packages-importing-apps",
      comment: "Reusable packages under packages/ must not depend on apps/ or infra/.",
      severity: "error",
      from: {
        path: "^packages/",
      },
      to: {
        path: "^(apps|infra)/",
      },
    },

    {
      name: "layer0-zero-workspace-deps",
      comment:
        "Leaf foundation packages (contracts, protocol SDKs, native audio, and Rattle verified cores) must not depend on other workspace packages.",
      severity: "error",
      from: {
        path: "^packages/(contracts|effect-acp|effect-codex-app-server|audio-cpp|extension-state|message-line|settle-script|transcript-order|tree-chat-graph|voice-delivery)/",
      },
      to: {
        path: "^(apps|infra|packages)/",
        pathNot: "^packages/$1/",
      },
    },
    {
      name: "contracts-no-node-builtins",
      comment: "Wire schemas in packages/contracts must stay runtime-agnostic (no Node built-ins).",
      severity: "error",
      from: {
        path: "^packages/contracts/src/",
      },
      to: {
        dependencyTypes: ["core"],
      },
    },

    {
      name: "shared-only-depends-on-contracts",
      comment: "packages/shared may only depend on packages/contracts within the workspace.",
      severity: "error",
      from: {
        path: "^packages/shared/src/",
      },
      to: {
        path: "^(apps|infra|packages)/",
        pathNot: "^packages/(shared|contracts)/",
      },
    },
    {
      name: "core-interfaces-only-lower-layers",
      comment:
        "Core domain interface and transport utility packages may only depend on contracts and shared.",
      severity: "error",
      from: {
        path: "^packages/(provider-core|source-control-core|secret-provider-core|ssh|tailscale|terminal-ghostty)/src/",
      },
      to: {
        path: "^(apps|infra|packages)/",
        pathNot: "^packages/($1|contracts|shared)/",
      },
    },

    {
      name: "provider-acp-no-concrete-flavors",
      comment:
        "packages/provider-acp is the shared ACP adapter base and must not import concrete provider flavors.",
      severity: "error",
      from: {
        path: "^packages/provider-acp/src/",
      },
      to: {
        path: "^packages/provider-(?!acp/|core/)",
      },
    },
    {
      name: "no-sibling-provider-adapter-imports",
      comment:
        "Concrete provider adapters must stay independent; put shared logic in provider-core or provider-acp.",
      severity: "error",
      from: {
        path: "^packages/(provider-(?!core/|acp/|testing/)[^/]+)/src/",
      },
      to: {
        path: "^packages/provider-(?!core/|acp/|testing/)",
        pathNot: "^packages/$1/",
      },
    },
    {
      name: "no-sibling-source-control-adapter-imports",
      comment:
        "Concrete source-control adapters must stay independent; put shared logic in source-control-core.",
      severity: "error",
      from: {
        path: "^packages/(source-control-(?!core/|definitions/|testing/)[^/]+)/src/",
        pathNot: "^packages/source-control-bitbucket-data-center/",
      },
      to: {
        path: "^packages/source-control-(?!core/|definitions/|testing/)",
        pathNot: "^packages/$1/",
      },
    },
    {
      name: "bitbucket-dc-only-extends-bitbucket",
      comment:
        "source-control-bitbucket-data-center may only extend source-control-bitbucket among concrete source-control adapters.",
      severity: "error",
      from: {
        path: "^packages/source-control-bitbucket-data-center/src/",
      },
      to: {
        path: "^packages/source-control-(?!core/|definitions/|testing/|bitbucket/|bitbucket-data-center/)",
      },
    },
    {
      name: "no-sibling-issue-tracker-adapter-imports",
      comment: "Issue-tracker adapters must stay independent of one another.",
      severity: "error",
      from: {
        path: "^packages/(issue-tracker-[^/]+)/src/",
      },
      to: {
        path: "^packages/issue-tracker-",
        pathNot: "^packages/$1/",
      },
    },
    {
      name: "adapters-no-client-runtime",
      comment: "Adapter packages must not depend on packages/client-runtime.",
      severity: "error",
      from: {
        path: "^packages/(provider|source-control|secret-provider|issue-tracker)-[^/]+/src/",
      },
      to: {
        path: "^packages/client-runtime/",
      },
    },
    {
      name: "no-server-code-in-client-or-shared-adapter-subpaths",
      comment: "Browser/mobile-safe client and shared adapter modules must not import src/server/.",
      severity: "error",
      from: {
        path: "^packages/(provider|source-control|secret-provider|issue-tracker)-[^/]+/src/(client|shared)/",
      },
      to: {
        path: "/src/server/",
      },
    },

    {
      name: "client-runtime-no-server-modules",
      comment: "packages/client-runtime must never import server-only adapter implementations.",
      severity: "error",
      from: {
        path: "^packages/client-runtime/src/",
      },
      to: {
        path: "/src/server/",
      },
    },
    {
      name: "client-runtime-platform-agnostic",
      comment:
        "packages/client-runtime owns non-rendering client logic and must not import React, Electron, or Node built-ins.",
      severity: "error",
      from: {
        path: "^packages/client-runtime/src/",
      },
      to: {
        path: "^(react|react-dom|react-native|electron)(/|$)",
      },
    },
    {
      name: "client-runtime-no-node-builtins",
      comment: "packages/client-runtime must stay browser- and mobile-safe (no Node built-ins).",
      severity: "error",
      from: {
        path: "^packages/client-runtime/src/",
      },
      to: {
        dependencyTypes: ["core"],
      },
    },

    {
      name: "client-apps-no-server-modules",
      comment: "Client applications must not import apps/server or server-only adapter modules.",
      severity: "error",
      from: {
        path: "^apps/(web|mobile|mobile-nitro|browser-extension)/src/",
      },
      to: {
        path: "^apps/server/|/src/server/",
      },
    },
    {
      name: "no-cross-app-imports",
      comment:
        "Apps must stay isolated from sibling apps; move shared logic into packages/client-runtime or packages/shared.",
      severity: "error",
      from: {
        path: "^apps/([^/]+)/src/",
        pathNot: "^apps/(desktop|mobile-nitro)/src/",
      },
      to: {
        path: "^apps/",
        pathNot: "^apps/$1/",
      },
    },
    {
      name: "desktop-no-cross-app-imports",
      comment:
        "apps/desktop must not import sibling apps except apps/server/package.json version metadata.",
      severity: "error",
      from: {
        path: "^apps/desktop/src/",
      },
      to: {
        path: "^apps/",
        pathNot: ["^apps/desktop/", "^apps/server/package\\.json$"],
      },
    },
    {
      name: "mobile-nitro-no-cross-app-imports",
      comment:
        "apps/mobile-nitro may only share declared i18n, asset, wrapped bundle, and browser-stream files from apps/mobile.",
      severity: "error",
      from: {
        path: "^apps/mobile-nitro/src/",
      },
      to: {
        path: "^apps/",
        pathNot: [
          "^apps/mobile-nitro/",
          "^apps/mobile/(gt\\.config\\.json|src/i18n/|assets/|src/features/(browser/preview-stream|devices/device-stream)\\.browser\\.ts|src/features/wrapped/wrappedWebBundle\\.generated\\.json)",
        ],
      },
    },
    {
      name: "infra-only-lower-layers",
      comment: "Infra workers may only depend on packages/contracts and packages/shared.",
      severity: "error",
      from: {
        path: "^infra/([^/]+)/src/",
      },
      to: {
        path: "^(apps|packages|infra)/",
        pathNot: "^(infra/$1|packages/(contracts|shared))/",
      },
    },

    {
      name: "client-runtime-errors-leaf",
      comment:
        "packages/client-runtime/src/errors/ is a leaf error layer and must not import other client-runtime modules.",
      severity: "error",
      from: {
        path: "^packages/client-runtime/src/errors/",
      },
      to: {
        path: "^packages/client-runtime/src/",
        pathNot: "^packages/client-runtime/src/errors/",
      },
    },
    {
      name: "apps-no-raw-rpc-clients-outside-rpc",
      comment: "Keep raw RPC clients encapsulated inside rpc/ modules.",
      severity: "error",
      from: {
        path: "^apps/[^/]+/src/",
        pathNot: "^apps/[^/]+/src/rpc/",
      },
      to: {
        path: "^packages/client-runtime/src/rpc/(client|clientGroup|http|session)\\.ts$",
      },
    },
    {
      name: "desktop-preload-no-main-process-modules",
      comment:
        "Electron preload scripts must not import main-process modules (backend, window, electron, app, updates, ssh, wsl).",
      severity: "error",
      from: {
        path: "^apps/desktop/src/[^/]*preload[^/]*\\.ts$",
      },
      to: {
        path: "^apps/desktop/src/(backend|window|electron|app|updates|ssh|wsl)/",
      },
    },
    {
      name: "server-domain-no-entrypoint-imports",
      comment:
        "Server domain modules must not import CLI or WebSocket process entrypoints (bin*, wsServer).",
      severity: "error",
      from: {
        path: "^apps/server/src/",
        pathNot:
          "^apps/server/src/(bin|binCli|binMain|server|serverStartup|serverRuntimeStartup|wsServer)\\.ts$",
      },
      to: {
        path: "^apps/server/src/(bin|binCli|binMain|wsServer)\\.ts$",
      },
    },
    {
      name: "server-orchestration-no-transport-entrypoints",
      comment:
        "apps/server/src/orchestration-v2/ must stay decoupled from HTTP, WebSocket, and CLI entrypoints.",
      severity: "error",
      from: {
        path: "^apps/server/src/orchestration-v2/",
      },
      to: {
        path: "^apps/server/src/(http|wsServer|server|bin|binCli|binMain)\\.ts$",
      },
    },
    {
      name: "server-persistence-no-upper-layers",
      comment:
        "Persistence layer must stay below transport, providers, MCP, peer, cloud, git/vcs, and terminal subsystems.",
      severity: "error",
      from: {
        path: "^apps/server/src/persistence/",
      },
      to: {
        path: "^apps/server/src/((mcp|provider|peer|cloud|relay|preview|terminal|git|vcs)/|(http|wsServer|server|bin|binCli|binMain)\\.ts$)",
      },
    },
    {
      name: "server-policy-no-upper-layers",
      comment:
        "apps/server/src/policy/ must stay independent of orchestration, providers, persistence, MCP, peer, cloud, and transport layers.",
      severity: "error",
      from: {
        path: "^apps/server/src/policy/",
      },
      to: {
        path: "^apps/server/src/(orchestration-v2|provider|mcp|persistence|peer|cloud|relay|git|vcs|terminal|preview)/",
      },
    },
    {
      name: "server-checkpointing-no-upper-layers",
      comment:
        "apps/server/src/checkpointing/ must stay independent of providers, MCP, peer, cloud, terminal, and transport entrypoints.",
      severity: "error",
      from: {
        path: "^apps/server/src/checkpointing/",
      },
      to: {
        path: "^apps/server/src/((mcp|provider|peer|cloud|relay|preview|terminal)/|(http|wsServer|server|bin|binCli|binMain)\\.ts$)",
      },
    },
    {
      name: "server-terminal-no-orchestration-or-transport",
      comment:
        "apps/server/src/terminal/ must stay decoupled from orchestration-v2, persistence, MCP, peer, cloud, and transport entrypoints.",
      severity: "error",
      from: {
        path: "^apps/server/src/terminal/",
      },
      to: {
        path: "^apps/server/src/((orchestration-v2|persistence|mcp|peer|cloud|relay)/|(http|wsServer|server|bin|binCli|binMain)\\.ts$)",
      },
    },
    {
      name: "web-ui-primitives-no-feature-imports",
      comment:
        "Web UI primitives under components/ui/ must stay feature-agnostic (no feature component folders, routes, or rpc).",
      severity: "error",
      from: {
        path: "^apps/web/src/components/ui/",
      },
      to: {
        path: "^apps/web/src/(components/(?!ui/)[^/]+/|routes/|rpc/)",
      },
    },
    {
      name: "web-components-no-route-imports",
      comment: "Web components must not depend on route definitions.",
      severity: "error",
      from: {
        path: "^apps/web/src/components/",
      },
      to: {
        path: "^apps/web/src/routes/",
      },
    },

    {
      name: "rattle-message-line-single-owner",
      comment:
        "Only apps/server/src/orchestration-v2/ may call @t3tools/message-line directly (single message-order authority).",
      severity: "error",
      from: {
        path: "^(apps|packages|infra)/",
        pathNot: "^(packages/message-line|apps/server/src/orchestration-v2)/",
      },
      to: {
        path: "^packages/message-line/",
      },
    },
    {
      name: "rattle-voice-delivery-single-owner",
      comment:
        "Only apps/server/src/fork/voiceTranscription/ may call @t3tools/voice-delivery directly.",
      severity: "error",
      from: {
        path: "^(apps|packages|infra)/",
        pathNot: "^(packages/voice-delivery|apps/server/src/fork/voiceTranscription)/",
      },
      to: {
        path: "^packages/voice-delivery/",
      },
    },
    {
      name: "rattle-tree-chat-graph-single-owner",
      comment: "Only apps/server/src/fork/treeChat/ may call @t3tools/tree-chat-graph directly.",
      severity: "error",
      from: {
        path: "^(apps|packages|infra)/",
        pathNot: "^(packages/tree-chat-graph|apps/server/src/fork/treeChat)/",
      },
      to: {
        path: "^packages/tree-chat-graph/",
      },
    },
    {
      name: "rattle-extension-state-single-owner",
      comment: "Only apps/browser-extension/ may call @t3tools/extension-state directly.",
      severity: "error",
      from: {
        path: "^(apps|packages|infra)/",
        pathNot: "^(packages/extension-state|apps/browser-extension)/",
      },
      to: {
        path: "^packages/extension-state/",
      },
    },

    {
      name: "no-circular-in-clean-packages",
      comment:
        "Foundation utilities, verified Rattle cores, and clean adapter packages must remain free of circular dependencies.",
      severity: "error",
      from: {
        path: "^packages/(shared|extension-state|message-line|settle-script|transcript-order|tree-chat-graph|voice-delivery|effect-acp|effect-codex-app-server|audio-cpp|ssh|tailscale|terminal-ghostty|secret-provider-[^/]+|issue-tracker-[^/]+|provider-acp|provider-copilot|provider-fx|provider-kiro|provider-muse|provider-pi|source-control-(?!github/)[^/]+)/src/",
      },
      to: {
        circular: true,
      },
    },
  ],
  options: {
    doNotFollow: {
      path: "node_modules|\\.repos",
    },
    exclude: {
      path: [
        "(^|/)(node_modules|dist|dist-electron|build|coverage|\\.vite-plus|\\.next|\\.astro|android|ios|vendor|Vendor|rattle|fixtures|testFixtures|__mocks__|__tests__|test|testkit|testing|replays|stories|benchmarks|\\.repos)(/|$)",
        "\\.(test|spec|story|stories|testkit|browser\\.test)\\.[cm]?[jt]sx?$",
      ],
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: "apps/web/tsconfig.json",
    },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
      mainFields: ["module", "main", "types", "typings"],
    },
    skipAnalysisNotInRules: true,
  },
};
