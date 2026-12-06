import type { ThreadDetailsItemId } from "../../components/chat/threadDetailsItems";

const FORK_THREAD_DETAILS_DEFAULT_VISIBILITY = {
  scripts: false,
  branch: false,
  gitActions: false,
  changes: false,
  machineLoad: true,
} as const satisfies Partial<Record<ThreadDetailsItemId, boolean>>;

type ThreadDetailsItemLike = {
  readonly id: string;
  readonly defaultVisible: boolean;
};

type ForkThreadDetailsItem<T> = T extends ThreadDetailsItemLike
  ? { readonly [K in keyof T]: K extends "defaultVisible" ? boolean : T[K] }
  : never;

export function applyForkThreadDetailsDefaults<
  const T extends ReadonlyArray<ThreadDetailsItemLike>,
>(items: T): ReadonlyArray<ForkThreadDetailsItem<T[number]>> {
  return items.map((item) => {
    const override = Object.hasOwn(FORK_THREAD_DETAILS_DEFAULT_VISIBILITY, item.id)
      ? FORK_THREAD_DETAILS_DEFAULT_VISIBILITY[
          item.id as keyof typeof FORK_THREAD_DETAILS_DEFAULT_VISIBILITY
        ]
      : undefined;
    return (
      override === undefined ? item : { ...item, defaultVisible: override }
    ) as ForkThreadDetailsItem<T[number]>;
  });
}
