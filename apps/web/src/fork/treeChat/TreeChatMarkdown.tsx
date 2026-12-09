import type { ScopedThreadRef } from "@t3tools/contracts";
import { normalizeMarkdownLinkDestination } from "@t3tools/shared/markdownLinks";

import { createMarkdownRenderer } from "../../components/chat/markdownRenderer";
import type { WordsHastOptions } from "../../markdown/wordsHast";

const SAFE_EXTERNAL_PROTOCOL = /^(?:https?|mailto):/i;
const SAFE_IMAGE_PROTOCOL = /^https?:\/\//i;

function isSafeExternalHref(href: string): boolean {
  if (!SAFE_EXTERNAL_PROTOCOL.test(href)) return false;
  if (/^mailto:/i.test(href)) return true;
  try {
    return new URL(href).hostname.length > 0;
  } catch {
    return false;
  }
}

function transformTreeChatUrl(url: string, key: string): string {
  const trimmed = url.trim();
  if (trimmed.length === 0) return "";
  if (key !== "href") {
    return SAFE_IMAGE_PROTOCOL.test(trimmed) && isSafeExternalHref(trimmed) ? trimmed : "";
  }
  const normalized = normalizeMarkdownLinkDestination(trimmed);
  return isSafeExternalHref(normalized) ? normalized : "";
}

const TREE_CHAT_MARKDOWN_OPTIONS: WordsHastOptions = {
  math: false,
  breaks: true,
  escapeHtml: false,
  insights: false,
  extensions: {},
  agentText: true,
};

const renderTreeChatMarkdown = createMarkdownRenderer({
  markdown: TREE_CHAT_MARKDOWN_OPTIONS,
  components: {
    a: function TreeChatLink({ node: _node, children, ...props }) {
      const href = props.href ? normalizeMarkdownLinkDestination(props.href) : "";
      if (!isSafeExternalHref(href)) {
        return <span>{children}</span>;
      }
      return (
        <a {...props} href={href} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      );
    },
    img: function TreeChatImage({ node: _node, ...props }) {
      if (!props.src) return props.alt ? <span>{props.alt}</span> : null;
      return <img {...props} />;
    },
  },
  urlTransform: (url, key) => transformTreeChatUrl(url, key),
});

export function TreeChatMarkdown(props: {
  readonly text: string;
  readonly threadRef?: ScopedThreadRef;
}) {
  const entry = renderTreeChatMarkdown.parse(props.text);
  renderTreeChatMarkdown.remember(props.text, entry);
  return (
    <div className="chat-markdown min-w-0 text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]">
      {renderTreeChatMarkdown.element(entry)}
    </div>
  );
}
