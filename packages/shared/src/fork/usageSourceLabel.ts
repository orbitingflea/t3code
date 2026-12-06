/**
 * Tracks explicit usage-source account labels by row key and applies them after upstream merging.
 * Overlaying labels in a post-pass keeps upstream merge logic untouched and preserves an explicit
 * label (even one matching a provider's default name, such as "Claude") across later unlabeled merges.
 */
export function createUsageSourceLabels() {
  const labels = new Map<string, string>();
  return {
    record(rowKey: string, label: string | undefined): void {
      if (label !== undefined) labels.set(rowKey, label);
    },
    apply<T extends { readonly displayName: string | null }>(
      accounts: ReadonlyMap<string, T>,
    ): readonly T[] {
      return [...accounts].map(([key, account]) => {
        const label = labels.get(key);
        return label === undefined ? account : { ...account, displayName: label };
      });
    },
  };
}
