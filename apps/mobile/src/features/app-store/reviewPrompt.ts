export const reviewPrompt = {
  threadShown: (_latestRun: { readonly runId: string; readonly status: string } | null): void => {},
  threadListShown: (): (() => void) | undefined => undefined,
};
