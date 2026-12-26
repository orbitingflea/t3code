import type {
  UsageLimitQuotaWeights,
  UsageLimitSourceAccount,
} from "@t3tools/contracts/providerUsageLimits";

const parseCheckedAt = (checkedAt: string): number => {
  const parsed = Date.parse(checkedAt);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};

/**
 * Collects what hubs say about an account besides its usage reading, and lays it over the merged
 * rows afterwards. A hub states an account's label and quota size even when it cannot read its usage.
 */
export function createHubAccountOverlay() {
  const labels = new Map<string, { readonly atMs: number; readonly label: string }>();
  const weightReports = new Map<
    string,
    ReadonlyArray<{ readonly atMs: number; readonly quotaWeights: UsageLimitQuotaWeights }>
  >();
  return {
    record(rowKey: string, account: UsageLimitSourceAccount): void {
      const atMs = parseCheckedAt(account.usageLimits.checkedAt);
      if (account.label !== undefined) {
        const existing = labels.get(rowKey);
        if (existing === undefined || atMs >= existing.atMs) {
          labels.set(rowKey, { atMs, label: account.label });
        }
      }
      if (account.quotaWeights) {
        weightReports.set(rowKey, [
          ...(weightReports.get(rowKey) ?? []),
          {
            atMs,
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
        let fiveHour: number | undefined;
        let sevenDay: number | undefined;
        if (reports) {
          for (const report of [...reports].sort((a, b) =>
            a.atMs < b.atMs ? -1 : a.atMs > b.atMs ? 1 : 0,
          )) {
            if (
              typeof report.quotaWeights.fiveHour === "number" &&
              Number.isFinite(report.quotaWeights.fiveHour)
            ) {
              fiveHour = report.quotaWeights.fiveHour;
            }
            if (
              typeof report.quotaWeights.sevenDay === "number" &&
              Number.isFinite(report.quotaWeights.sevenDay)
            ) {
              sevenDay = report.quotaWeights.sevenDay;
            }
          }
        }
        const quotaWeights: UsageLimitQuotaWeights | undefined =
          fiveHour !== undefined || sevenDay !== undefined
            ? {
                ...(fiveHour !== undefined ? { fiveHour } : {}),
                ...(sevenDay !== undefined ? { sevenDay } : {}),
              }
            : undefined;
        return {
          ...account,
          displayName: labels.get(rowKey)?.label ?? account.displayName,
          ...(quotaWeights ? { quotaWeights } : {}),
        };
      });
    },
  };
}
