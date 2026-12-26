import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { insertInlineContextReference } from "../composerEditor/inlineContextReferences.ts";

/** Puts a removed reference back where `before` had it, or at the end once the text on both sides changed. */
export function restoreInlineContextReference(
  prompt: string,
  before: string,
  contextId: string,
): string {
  const removed = collectComposerContextReferences(before).find(
    (reference) => reference.contextId === contextId,
  );
  if (!removed) return prompt;
  const lead = before.slice(0, removed.start);
  const tail = before.slice(before[removed.end] === " " ? removed.end + 1 : removed.end);
  const hasLead = prompt.startsWith(lead);
  let offset = hasLead ? lead.length : prompt.length;
  if (tail.trim() && prompt.endsWith(tail) && !(hasLead && lead.trim())) {
    offset = prompt.length - tail.length;
  } else if (!tail && !hasLead) {
    const trimmedLead = lead.trimEnd();
    if (prompt.startsWith(trimmedLead)) offset = trimmedLead.length;
  }
  return insertInlineContextReference(prompt, offset, removed).prompt;
}

/** Adds `item` ahead of the first entry that followed it in `before`. */
export function restoreListItem<T extends { readonly id: string }>(
  items: ReadonlyArray<T>,
  before: ReadonlyArray<T>,
  item: T,
): T[] {
  const removedAt = before.findIndex(({ id }) => id === item.id);
  const followers = new Set(before.slice(removedAt + 1).map(({ id }) => id));
  const restored = items.filter(({ id }) => id !== item.id);
  const next = restored.findIndex(({ id }) => followers.has(id));
  restored.splice(next === -1 ? restored.length : next, 0, item);
  return restored;
}
