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
  const weights = new Map<
    string,
    { readonly atMs: number; readonly quotaWeights: UsageLimitQuotaWeights }
  >();
  return {
    record(rowKey: string, account: UsageLimitSourceAccount): void {
      if (account.label !== undefined) labels.set(rowKey, account.label);
      const atMs = Date.parse(account.usageLimits.checkedAt);
      const known = weights.get(rowKey);
      if (account.quotaWeights && (!known || atMs > known.atMs)) {
        weights.set(rowKey, { atMs, quotaWeights: account.quotaWeights });
      }
    },
    apply<T extends { readonly displayName: string | null }>(
      accounts: ReadonlyMap<string, T>,
    ): ReadonlyArray<T & { readonly quotaWeights?: UsageLimitQuotaWeights }> {
      return [...accounts].map(([rowKey, account]) => {
        const quotaWeights = weights.get(rowKey)?.quotaWeights;
        return {
          ...account,
          displayName: labels.get(rowKey) ?? account.displayName,
          ...(quotaWeights ? { quotaWeights } : {}),
        };
      });
    },
  };
}
