import type { ScopedThreadRef, TreeNodeRole } from "@t3tools/contracts";
import { normalizeMarkdownLinkDestination } from "@t3tools/shared/markdownLinks";
import {
  createContext,
  memo,
  Suspense,
  type ClipboardEvent as ReactClipboardEvent,
  use,
} from "react";

import { MarkdownCodeBlock, SuspenseShikiCodeBlock } from "../../components/chat/MarkdownCodeBlock";
import {
  extractCodeBlock,
  extractFenceLanguage,
  extractFenceTitle,
  extractPreCodeMeta,
} from "../../components/chat/MarkdownCodeBlock.logic";
import { MarkdownDetails } from "../../components/chat/MarkdownDetails";
import { handleMarkdownFragmentClick } from "../../components/chat/markdownFragments";
import { createMarkdownRenderer } from "../../components/chat/markdownRenderer";
import { MarkdownTable } from "../../components/chat/MarkdownTable";
import { RenderErrorBoundary } from "../../components/RenderErrorBoundary";
import { useClientSettings } from "../../hooks/useSettings";
import { useRenderedAppearance } from "../../hooks/useTheme";
import { type DiffThemeName, useDiffThemeName } from "../../lib/diffRendering";
import { cn } from "../../lib/utils";
import { chatMarkdownClipboardPayload } from "../../markdown-clipboard";
import type { WordsHastOptions } from "../../markdown/wordsHast";

const SAFE_EXTERNAL_PROTOCOL = /^(?:https?|mailto):/i;
const SAFE_IMAGE_PROTOCOL = /^https?:\/\//i;

interface TreeChatMarkdownThemeValue {
  readonly resolvedTheme: "light" | "dark";
  readonly diffThemeName: DiffThemeName;
}

const TreeChatMarkdownThemeContext = createContext<TreeChatMarkdownThemeValue>({
  resolvedTheme: "dark",
  diffThemeName: "pierre-dark",
});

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
  if (trimmed.startsWith("#")) return trimmed;
  const normalized = normalizeMarkdownLinkDestination(trimmed);
  return isSafeExternalHref(normalized) ? normalized : "";
}

const TREE_CHAT_MARKDOWN_COMPONENTS: NonNullable<
  Parameters<typeof createMarkdownRenderer>[0]["components"]
> = {
  a: function TreeChatLink({ node: _node, children, ...props }) {
    const rawHref = props.href ?? "";
    if (rawHref.startsWith("#")) {
      return (
        <a
          {...props}
          href={rawHref}
          onClick={(event) => {
            props.onClick?.(event);
            handleMarkdownFragmentClick(event, rawHref);
          }}
        >
          {children}
        </a>
      );
    }
    const href = rawHref ? normalizeMarkdownLinkDestination(rawHref) : "";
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
  table: function TreeChatTable({ node: _node, ...props }) {
    return <MarkdownTable {...props} />;
  },
  details: function TreeChatDetails({ node: _node, children, open, dir }) {
    return (
      <MarkdownDetails open={open} dir={dir}>
        {children}
      </MarkdownDetails>
    );
  },
  pre: function TreeChatPre({ node, children, ...props }) {
    const { resolvedTheme, diffThemeName } = use(TreeChatMarkdownThemeContext);
    const codeBlock = extractCodeBlock(children);
    if (!codeBlock) {
      return <pre {...props}>{children}</pre>;
    }
    const language = extractFenceLanguage(codeBlock.className);
    const fenceTitle = extractFenceTitle(extractPreCodeMeta(node));
    const fallbackPre = <pre {...props}>{children}</pre>;
    return (
      <MarkdownCodeBlock
        code={codeBlock.code}
        language={language}
        fenceTitle={fenceTitle}
        theme={resolvedTheme}
        isStreaming={false}
      >
        <RenderErrorBoundary
          resetKeys={[codeBlock.code, language, diffThemeName]}
          fallback={fallbackPre}
        >
          <Suspense fallback={fallbackPre}>
            <SuspenseShikiCodeBlock
              className={codeBlock.className}
              code={codeBlock.code}
              themeName={diffThemeName}
              isStreaming={false}
            />
          </Suspense>
        </RenderErrorBoundary>
      </MarkdownCodeBlock>
    );
  },
};

const USER_MESSAGE_EXTENSIONS = { userMessage: true, leadingWhitespace: true } as const;
const EMPTY_EXTENSIONS = {} as const;

const rendererCache = new Map<string, ReturnType<typeof createMarkdownRenderer>>();

function getTreeChatMarkdownRenderer(role: TreeNodeRole, math: boolean) {
  const key = `${role}:${math ? "1" : "0"}`;
  let renderer = rendererCache.get(key);
  if (!renderer) {
    const options: WordsHastOptions =
      role === "user"
        ? {
            math,
            breaks: true,
            escapeHtml: true,
            insights: false,
            extensions: USER_MESSAGE_EXTENSIONS,
            agentText: false,
          }
        : {
            math,
            breaks: true,
            escapeHtml: false,
            insights: false,
            extensions: EMPTY_EXTENSIONS,
            agentText: true,
          };
    renderer = createMarkdownRenderer({
      markdown: options,
      components: TREE_CHAT_MARKDOWN_COMPONENTS,
      urlTransform: (url, keyName) => transformTreeChatUrl(url, keyName),
    });
    rendererCache.set(key, renderer);
  }
  return renderer;
}

export const TreeChatMarkdown = memo(function TreeChatMarkdown(props: {
  readonly text: string;
  readonly role?: TreeNodeRole;
  readonly threadRef?: ScopedThreadRef;
  readonly className?: string;
}) {
  const role = props.role ?? "assistant";
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const mathEnabled = useClientSettings((settings) => settings.mathRenderingEnabled);
  const renderer = getTreeChatMarkdownRenderer(role, mathEnabled);
  const entry = renderer.parse(props.text);
  renderer.remember(props.text, entry);

  const handleCopy = (event: ReactClipboardEvent<HTMLDivElement>) => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !event.clipboardData) return;
    const payload = chatMarkdownClipboardPayload(selection);
    if (!payload) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", payload.text);
    event.clipboardData.setData("text/html", payload.html);
  };

  return (
    <TreeChatMarkdownThemeContext value={{ resolvedTheme, diffThemeName }}>
      <div
        className={cn(
          "chat-markdown w-full min-w-0 text-sm leading-relaxed [overflow-wrap:anywhere] [word-break:break-word]",
          role === "user"
            ? "user-message-markdown text-message-foreground"
            : "text-foreground/[calc(90%+var(--appearance-contrast-boost)/10)]",
          props.className,
        )}
        onCopy={handleCopy}
      >
        {renderer.element(entry)}
      </div>
    </TreeChatMarkdownThemeContext>
  );
});
