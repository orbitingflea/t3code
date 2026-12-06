interface VisibleQueuedRunEntry<T> {
  readonly item: T;
  readonly position: number;
}

export function visibleQueuedRunEntries<T extends { readonly runId: unknown }>(
  items: ReadonlyArray<T>,
  visibleRows: number,
  showAll: boolean,
  editingRunId: unknown,
): ReadonlyArray<VisibleQueuedRunEntry<T>> {
  const collapse = items.length > visibleRows && !showAll;
  const entries: Array<VisibleQueuedRunEntry<T>> = [];
  for (const [position, item] of items.entries()) {
    if (
      !collapse ||
      position < visibleRows - 1 ||
      (item.runId !== null && item.runId === editingRunId)
    ) {
      entries.push({ item, position });
    }
  }
  return entries;
}
