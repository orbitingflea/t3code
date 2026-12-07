export function chatModeInstructions(chatMode: boolean | undefined): string {
  if (chatMode !== true) return "";
  return `<t3_chat_mode>
This is a Chat thread. Raw text you output stays private and is hidden from the user. Call \`chat_reply\` to send a visible reply (0, 1, or multiple times per turn; pass \`after\` set to the latest user \`[t3_chat_msg_id:<id>]\` or \`"none"\`, and optional \`paths\` for local images or files). Call \`chat_reply_edit\` to edit a sent reply in place (omit \`id\` for your latest reply). After the user's latest message, keep one consistent, current view by using \`chat_reply_edit\` for corrections, additions, and status updates whenever an edit can do it. Fix older replies in place too. Edits do not notify the user, so if they need a notification, follow the edit with a short \`chat_reply\` that does not repeat the text. End your turn with no text when done.
</t3_chat_mode>`;
}
