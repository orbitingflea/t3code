declare const process: { readonly env: Readonly<Record<string, string | undefined>> };

interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

function resolveBuildCliReleaseRepository(): string {
  return (
    process.env.T3CODE_FORK_UPDATE_REPOSITORY?.trim() ||
    process.env.T3CODE_DESKTOP_UPDATE_REPOSITORY?.trim() ||
    process.env.GITHUB_REPOSITORY?.trim() ||
    ""
  );
}

/**
 * Dev mode outputs ESM for HMR, which leaves `import.meta.env` in the bundle, and Hermes cannot
 * parse it. Release builds strip it on their own.
 */
export default function stripImportMetaEnv(context: { readonly mode: string }) {
  return {
    name: "t3-strip-import-meta-env",
    options(options: BuildOptions) {
      return {
        ...options,
        transform: {
          ...options.transform,
          define: {
            ...options.transform?.define,
            ...(context.mode === "development" ? { "import.meta.env": "undefined" } : {}),
            __T3CODE_BUILD_CLI_RELEASE_REPOSITORY__: JSON.stringify(
              resolveBuildCliReleaseRepository(),
            ),
          },
        },
      };
    },
  };
}
