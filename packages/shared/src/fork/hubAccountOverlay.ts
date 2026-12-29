import type {
  UsageLimitQuotaWeights,
  UsageLimitSourceAccount,
} from "@t3tools/contracts/providerUsageLimits";

interface DatedValue<T> {
  readonly atMs: number;
  readonly value: T;
}

interface TrackedQuotaWeights {
  fiveHour?: DatedValue<number>;
  sevenDay?: DatedValue<number>;
}

const parseCheckedAt = (checkedAt: string): number => {
  const parsed = Date.parse(checkedAt);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};

const pickLatest = <T>(current: DatedValue<T> | undefined, atMs: number, value: T): DatedValue<T> =>
  current === undefined || atMs >= current.atMs ? { atMs, value } : current;

const finiteWeight = (value: number | undefined): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/**
 * Collects what hubs say about an account besides its usage reading, and lays it over the merged
 * rows afterwards. A hub states an account's label and quota size even when it cannot read its usage.
 */
export function createHubAccountOverlay() {
  const labels = new Map<string, DatedValue<string>>();
  const weights = new Map<string, TrackedQuotaWeights>();
  return {
    record(rowKey: string, account: UsageLimitSourceAccount): void {
      const atMs = parseCheckedAt(account.usageLimits.checkedAt);
      if (account.label !== undefined) {
        labels.set(rowKey, pickLatest(labels.get(rowKey), atMs, account.label));
      }
      if (account.quotaWeights) {
        const fiveHour = finiteWeight(account.quotaWeights.fiveHour);
        const sevenDay = finiteWeight(account.quotaWeights.sevenDay);
        if (fiveHour !== undefined || sevenDay !== undefined) {
          let tracked = weights.get(rowKey);
          if (tracked === undefined) {
            tracked = {};
            weights.set(rowKey, tracked);
          }
          if (fiveHour !== undefined) {
            tracked.fiveHour = pickLatest(tracked.fiveHour, atMs, fiveHour);
          }
          if (sevenDay !== undefined) {
            tracked.sevenDay = pickLatest(tracked.sevenDay, atMs, sevenDay);
          }
        }
      }
    },
    apply<T extends { readonly displayName: string | null }>(
      accounts: ReadonlyMap<string, T>,
    ): ReadonlyArray<T & { readonly quotaWeights?: UsageLimitQuotaWeights }> {
      return [...accounts].map(([rowKey, account]) => {
        const tracked = weights.get(rowKey);
        const quotaWeights: UsageLimitQuotaWeights | undefined = tracked
          ? {
              ...(tracked.fiveHour !== undefined ? { fiveHour: tracked.fiveHour.value } : {}),
              ...(tracked.sevenDay !== undefined ? { sevenDay: tracked.sevenDay.value } : {}),
            }
          : undefined;
        return {
          ...account,
          displayName: labels.get(rowKey)?.value ?? account.displayName,
          ...(quotaWeights ? { quotaWeights } : {}),
        };
      });
    },
  };
}
