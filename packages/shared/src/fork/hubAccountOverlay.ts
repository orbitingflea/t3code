import type {
  UsageLimitQuotaWeights,
  UsageLimitSourceAccount,
} from "@t3tools/contracts/providerUsageLimits";

/**
 * Collects what hubs say about an account besides its usage reading, and lays it over the merged
 * rows afterwards. A hub states an account's label and quota size even when it cannot read its usage.
 */
export function createHubAccountOverlay() {
  const labels = new Map<string, string>();
  const weightReports = new Map<
    string,
    ReadonlyArray<{ readonly atMs: number; readonly quotaWeights: UsageLimitQuotaWeights }>
  >();
  return {
    record(rowKey: string, account: UsageLimitSourceAccount): void {
      if (account.label !== undefined) labels.set(rowKey, account.label);
      if (account.quotaWeights) {
        weightReports.set(rowKey, [
          ...(weightReports.get(rowKey) ?? []),
          {
            atMs: Date.parse(account.usageLimits.checkedAt),
            quotaWeights: account.quotaWeights,
          },
        ]);
      }
    },
    apply<T extends { readonly displayName: string | null }>(
      accounts: ReadonlyMap<string, T>,
    ): ReadonlyArray<T & { readonly quotaWeights?: UsageLimitQuotaWeights }> {
      return [...accounts].map(([rowKey, account]) => {
        const reports = weightReports.get(rowKey);
        // Each weight comes from the newest report that has it.
        const quotaWeights: UsageLimitQuotaWeights | undefined =
          reports &&
          Object.assign(
            {},
            ...[...reports].sort((a, b) => a.atMs - b.atMs).map((report) => report.quotaWeights),
          );
        return {
          ...account,
          displayName: labels.get(rowKey) ?? account.displayName,
          ...(quotaWeights ? { quotaWeights } : {}),
        };
      });
    },
  };
}
