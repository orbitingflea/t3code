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
  const rawLead = before.slice(0, removed.start);
  const rawTail = before.slice(removed.end);
  const lead = rawLead.endsWith(" ") ? rawLead.slice(0, -1) : rawLead;
  const tail = rawTail.startsWith(" ") ? rawTail.slice(1) : rawTail;
  const hasTail = tail.trim() !== "";
  const atSpace = (char: string | undefined) => char === undefined || /\s/.test(char);
  const tailAt = prompt.length - tail.length;
  let offset = prompt.length;
  if (hasTail && prompt.endsWith(rawTail)) offset = prompt.length - rawTail.length;
  else if (hasTail && prompt.endsWith(tail) && atSpace(prompt[tailAt - 1])) offset = tailAt;
  else if ((lead.trim() || hasTail) && prompt.startsWith(rawLead)) offset = rawLead.length;
  else if (lead.trim() && prompt.startsWith(lead) && atSpace(prompt[lead.length]))
    offset = lead.length;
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
