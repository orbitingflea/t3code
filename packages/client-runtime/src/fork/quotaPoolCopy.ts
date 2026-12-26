export const QUOTA_POOL_COPY = {
  kindLabel: "Quota pool",
  menuDescription: "Pooled account quotas, history, and reset credits",
  addTitle: "Add a quota pool",
  description: (environmentLabel: string) =>
    `Read pooled account quotas, history, and reset credits on ${environmentLabel}. The key stays on that server.`,
  urlLabel: "Pool URL",
  keyLabel: "Bearer key",
  urlQueryProblem: "Enter a pool URL without a query string or fragment.",
  keyRequiredProblem: "Enter the bearer key.",
} as const;
