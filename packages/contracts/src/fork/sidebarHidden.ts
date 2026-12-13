import * as Schema from "effect/Schema";

export const HIDDEN_THREAD_TAG = "t3:hidden" as const;

export function isHiddenThread(
  thread: { readonly tags?: ReadonlyArray<string> | undefined } | null | undefined,
): boolean {
  return thread?.tags?.includes(HIDDEN_THREAD_TAG) === true;
}

export function withHiddenThreadTag(
  tags: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  if (tags === undefined || tags.length === 0) return [HIDDEN_THREAD_TAG];
  if (tags.includes(HIDDEN_THREAD_TAG)) return tags;
  return [...tags, HIDDEN_THREAD_TAG];
}

export function withoutHiddenThreadTag(
  tags: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  if (tags === undefined || tags.length === 0) return [];
  if (!tags.includes(HIDDEN_THREAD_TAG)) return tags;
  return tags.filter((tag) => tag !== HIDDEN_THREAD_TAG);
}

export const HiddenThreadCreateFields = {
  hidden: Schema.optional(
    Schema.Boolean.annotate({
      description: "Place in sidebar Hidden shelf. Defaults to true for agent-created threads.",
    }),
  ),
} as const;
