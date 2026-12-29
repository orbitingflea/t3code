import { useAtomValue } from "@effect/atom-react";
import {
  classifyMarkdownImageSource,
  markdownImageSourceFragment,
} from "@t3tools/client-runtime/markdown-images";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { TreeNodeRole } from "@t3tools/contracts/fork/treeChat";
import { joinPath } from "@t3tools/shared/fileLinks";
import {
  isMarkdownFileLinkLabel,
  isWindowsDrivePathHref,
  knownPosixFileRoots,
  normalizeMarkdownLinkDestination,
  shouldRenderMarkdownImageAsFileLink,
} from "@t3tools/shared/markdownLinks";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import * as Atom from "effect/reactivity/Atom";
import { TriangleAlert } from "lucide-react";
import {
  createContext,
  memo,
  Suspense,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  use,
  useState,
} from "react";

import { useAssetUrlState, useShownImageAssetUrlState } from "../../assets/assetUrls";
import ChatMarkdown from "../../components/ChatMarkdown";
import { MarkdownCodeBlock, SuspenseShikiCodeBlock } from "../../components/chat/MarkdownCodeBlock";
import {
  extractCodeBlock,
  extractFenceLanguage,
  extractFenceTitle,
  extractPreCodeMeta,
  nodeToPlainText,
} from "../../components/chat/MarkdownCodeBlock.logic";
import { MarkdownDetails } from "../../components/chat/MarkdownDetails";
import { handleMarkdownFragmentClick } from "../../components/chat/markdownFragments";
import { MarkdownMermaidCodeBlock } from "../../components/chat/MarkdownMermaidCodeBlock";
import { createMarkdownRenderer } from "../../components/chat/markdownRenderer";
import { MarkdownTable } from "../../components/chat/MarkdownTable";
import { RenderErrorBoundary } from "../../components/RenderErrorBoundary";
import { useClientSettings } from "../../hooks/useSettings";
import { useRenderedAppearance } from "../../hooks/useTheme";
import { type DiffThemeName, useDiffThemeName } from "../../lib/diffRendering";
import { cn } from "../../lib/utils";
import { chatMarkdownClipboardPayload } from "@t3tools/shared/markdownClipboard";
import {
  isLocalEditorFileHref,
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
  rewriteMarkdownFileUriHref,
} from "../../markdown-links";
import type { WordsHastOptions } from "../../markdown/wordsHast";
import { serverEnvironment } from "../../state/server";
import {
  hostFileAnchorHref,
  hostFileLinkHref,
  hostFileLinkLabel,
  useHostFileOrigins,
} from "../hostFileLinks";
import { VerifiedFileLink } from "../VerifiedFileLink";
import {
  type TreeChatLightboxImage,
  TreeChatRichInteractionContext,
} from "./TreeChatImageLightbox";
import { TreeChatRichBlockView } from "./TreeChatRichBlock";
import {
  isDiffFenceLanguage,
  isRichJsonFenceLanguage,
  parseDiffFenceBlock,
  parseTreeChatRichBlock,
} from "./treeChatRichBlocks";

const SAFE_EXTERNAL_PROTOCOL = /^(?:https?|mailto):/i;
const SAFE_RELATIVE_PROTOCOL = /^(?:https?|ircs?|mailto|xmpp)$/i;
const NO_HOME_ATOM = Atom.make<string | null>(null);

const hostHomeDirectoryAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) => get(serverEnvironment.configValueAtom(environmentId))?.homeDirectory || null,
  ).pipe(Atom.withLabel(`tree-chat-host-home-directory:${environmentId}`)),
);

function useHostHomeDirectory(environmentId: EnvironmentId | null): string | null {
  return useAtomValue(environmentId === null ? NO_HOME_ATOM : hostHomeDirectoryAtom(environmentId));
}

interface TreeChatMarkdownContextValue {
  readonly text: string;
  readonly resolvedTheme: "light" | "dark";
  readonly diffThemeName: DiffThemeName;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly cwd?: string | undefined;
  readonly hostFileOrigins: readonly string[];
  readonly homeDirectory: string | null;
  readonly onQuote?: ((quoteText: string) => void) | undefined;
}

const TreeChatMarkdownContext = createContext<TreeChatMarkdownContextValue>({
  text: "",
  resolvedTheme: "dark",
  diffThemeName: "pierre-dark",
  hostFileOrigins: [],
  homeDirectory: null,
});

const TreeChatInsideLinkContext = createContext(false);

function isSafeExternalHref(href: string): boolean {
  if (!SAFE_EXTERNAL_PROTOCOL.test(href)) return false;
  if (/^mailto:/i.test(href)) return true;
  try {
    return new URL(href).hostname.length > 0;
  } catch {
    return false;
  }
}

function isHomeRelativePath(value: string): boolean {
  return value.startsWith("~/") || value.startsWith("~\\") || /^~%5c/i.test(value);
}

function encodeHomeDirectoryPrefix(homeDirectory: string): string {
  return homeDirectory.replace(/[%#?]/g, (character) => encodeURIComponent(character));
}

function expandHomeRelativePath(value: string, homeDirectory: string | null): string {
  if (!homeDirectory) return value;
  const separator: "/" | "\\" = isWindowsAbsolutePath(homeDirectory) ? "\\" : "/";
  const safeHome = encodeHomeDirectoryPrefix(homeDirectory);
  if (value.startsWith("~/")) {
    return joinPath(safeHome, value.slice(2), separator);
  }
  if (separator === "\\") {
    if (value.startsWith("~\\")) {
      return joinPath(safeHome, value.slice(2), "\\");
    }
    if (/^~%5c/i.test(value)) {
      return joinPath(safeHome, value.slice(4).replace(/%5c/gi, "\\"), "\\");
    }
  }
  return value;
}

function safeRelativeOrExternalUrl(value: string): string {
  const colon = value.indexOf(":");
  const before = (character: string) => {
    const at = value.indexOf(character);
    return at !== -1 && colon > at;
  };
  return colon === -1 ||
    before("/") ||
    before("?") ||
    before("#") ||
    SAFE_RELATIVE_PROTOCOL.test(value.slice(0, colon))
    ? value
    : "";
}

function transformTreeChatUrl(url: string, key: string): string {
  const trimmed = url.trim();
  if (trimmed.length === 0) return "";
  if (key !== "href") {
    if (/^file:\/\//i.test(trimmed)) {
      return rewriteMarkdownFileUriHref(trimmed) ?? trimmed;
    }
    if (isWindowsDrivePathHref(trimmed) || isHomeRelativePath(trimmed)) {
      return trimmed;
    }
    return safeRelativeOrExternalUrl(trimmed);
  }
  if (trimmed.startsWith("#")) return trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    const rewritten = rewriteMarkdownFileUriHref(trimmed);
    if (rewritten !== null) return rewritten;
  }
  if (
    isWindowsDrivePathHref(trimmed) ||
    isHomeRelativePath(trimmed) ||
    isLocalEditorFileHref(trimmed)
  ) {
    return trimmed;
  }
  return safeRelativeOrExternalUrl(trimmed);
}

function hastHasImage(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const element = node as { tagName?: unknown; children?: unknown };
  if (element.tagName === "img") return true;
  return Array.isArray(element.children) && element.children.some(hastHasImage);
}

function codeSpan(text: string): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

function linkDestination(href: string): string {
  if (isWindowsDrivePathHref(href)) {
    return href
      .replaceAll("\\", "/")
      .replace(/[<>&]/g, (character) => encodeURIComponent(character));
  }
  return href.replace(/[\\<>&]/g, "\\$&");
}

function normalizeLinkHref(href: string): string {
  const destination = normalizeMarkdownLinkDestination(href);
  return rewriteMarkdownFileUriHref(destination) ?? destination;
}

function stopCardPropagation(event: ReactPointerEvent | ReactMouseEvent) {
  event.stopPropagation();
}

function TreeChatFileChip(props: {
  readonly markdown: string;
  readonly cwd?: string | undefined;
  readonly threadRef: ScopedThreadRef;
}) {
  return (
    <span
      data-slot="tree-chat-file-link"
      onPointerDown={stopCardPropagation}
      onMouseUp={stopCardPropagation}
      onClick={stopCardPropagation}
    >
      <ChatMarkdown inline text={props.markdown} cwd={props.cwd} threadRef={props.threadRef} />
    </span>
  );
}

function TreeChatImageFallback(props: {
  readonly alt: string;
  readonly detail?: string | undefined;
}) {
  return (
    <span
      data-slot="tree-chat-image-fallback"
      className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/40 px-2 py-1 text-xs text-muted-foreground"
    >
      <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
      <span>{[props.detail ?? "Image unavailable", props.alt].filter(Boolean).join(" · ")}</span>
    </span>
  );
}

function TreeChatEmbeddedImage(props: {
  readonly src: string;
  readonly alt: string;
  readonly caption: string;
  readonly insideLink: boolean;
  readonly onPreview: (image: TreeChatLightboxImage) => void;
  readonly onQuote?: ((quoteText: string) => void) | undefined;
  readonly onShowTooltip: (text: string, clientX: number, clientY: number) => void;
  readonly onHideTooltip: () => void;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (failedSrc === props.src) {
    return <TreeChatImageFallback alt={props.alt || props.caption} />;
  }

  const label = props.caption || props.alt || "Embedded image";
  const imageNode = (
    <img
      src={props.src}
      alt={props.alt}
      decoding="async"
      loading="lazy"
      draggable={false}
      className="block max-h-75 h-auto w-full bg-(--tree-rich-surface) object-contain"
      onError={() => setFailedSrc(props.src)}
    />
  );

  if (props.insideLink) {
    return (
      <span className="mt-2 block" data-slot="tree-chat-image">
        {imageNode}
      </span>
    );
  }

  const captionQuote =
    props.caption.length > 0
      ? `${props.alt && props.alt !== props.caption ? `${props.alt} · ` : ""}${props.caption}`
      : "";
  const captionTooltip = props.caption.length > 0 ? `Quote figure: ${props.caption}` : "";

  return (
    <span className="mt-2 block" data-slot="tree-chat-image">
      <button
        type="button"
        data-slot="tree-chat-image-trigger"
        aria-label={`Preview ${label}`}
        className="block w-full cursor-zoom-in overflow-hidden rounded-lg border border-border bg-(--tree-rich-surface) p-0 transition-colors duration-150 hover:border-ring focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        onPointerDown={stopCardPropagation}
        onMouseUp={stopCardPropagation}
        onClick={(event) => {
          event.stopPropagation();
          props.onHideTooltip();
          props.onPreview({
            src: props.src,
            alt: props.alt,
            caption: props.caption || undefined,
          });
        }}
      >
        {imageNode}
      </button>
      {props.caption.length > 0 ? (
        <span
          role="button"
          tabIndex={0}
          data-slot="tree-chat-image-caption"
          data-rich-quote={captionQuote}
          aria-label={captionTooltip}
          className="mt-1.5 block cursor-pointer rounded-sm px-1 py-0.5 text-xs leading-snug text-muted-foreground transition-colors duration-150 select-none hover:bg-(--tree-rich-track) hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          onPointerEnter={(event) =>
            props.onShowTooltip(captionTooltip, event.clientX, event.clientY)
          }
          onPointerMove={(event) =>
            props.onShowTooltip(captionTooltip, event.clientX, event.clientY)
          }
          onPointerLeave={props.onHideTooltip}
          onPointerDown={stopCardPropagation}
          onMouseUp={stopCardPropagation}
          onClick={(event) => {
            event.stopPropagation();
            props.onHideTooltip();
            props.onQuote?.(captionQuote);
          }}
          onKeyDown={(event: ReactKeyboardEvent) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              event.stopPropagation();
              props.onHideTooltip();
              props.onQuote?.(captionQuote);
            }
          }}
        >
          {props.caption}
        </span>
      ) : null}
    </span>
  );
}

function TreeChatAssetEmbeddedImage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly path: string;
  readonly hostOnly: boolean;
  readonly fragment: string;
  readonly alt: string;
  readonly caption: string;
  readonly insideLink: boolean;
  readonly onPreview: (image: TreeChatLightboxImage) => void;
  readonly onQuote?: ((quoteText: string) => void) | undefined;
  readonly onShowTooltip: (text: string, clientX: number, clientY: number) => void;
  readonly onHideTooltip: () => void;
}) {
  const resource = {
    _tag: "media-file" as const,
    threadId: props.threadRef.threadId,
    path: props.path,
    ...(props.hostOnly ? { hostOnly: true as const } : {}),
  };
  const liveAssetUrl = useAssetUrlState(props.threadRef.environmentId, resource);
  const assetUrl = useShownImageAssetUrlState(
    props.threadRef.environmentId,
    resource,
    liveAssetUrl,
  );

  if (assetUrl._tag === "Failure") {
    const detail =
      assetUrl.reason === "missing-file-access" ? "File access required" : "Image unavailable";
    return <TreeChatImageFallback alt={props.alt || props.caption} detail={detail} />;
  }

  if (assetUrl._tag !== "Success") {
    return (
      <span
        role="status"
        aria-label="Loading image"
        data-slot="tree-chat-image-loading"
        className="mt-2 block aspect-video w-full rounded-lg border border-border/60 bg-muted/40"
      />
    );
  }

  const src = assetUrl.url + props.fragment;
  return (
    <TreeChatEmbeddedImage
      src={src}
      alt={props.alt}
      caption={props.caption}
      insideLink={props.insideLink}
      onPreview={props.onPreview}
      onQuote={props.onQuote}
      onShowTooltip={props.onShowTooltip}
      onHideTooltip={props.onHideTooltip}
    />
  );
}

const TREE_CHAT_MARKDOWN_COMPONENTS: NonNullable<
  Parameters<typeof createMarkdownRenderer>[0]["components"]
> = {
  a: function TreeChatLink({ node, children, ...props }) {
    const scope = use(TreeChatMarkdownContext);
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
          <TreeChatInsideLinkContext value>{children}</TreeChatInsideLinkContext>
        </a>
      );
    }

    const href = rawHref ? normalizeLinkHref(rawHref) : "";
    const hasImage = hastHasImage(node);
    if (scope.threadRef !== undefined && href.length > 0 && !hasImage) {
      const hostPath = hostFileAnchorHref(href, node, scope.hostFileOrigins);
      const expandedPath = expandHomeRelativePath(hostPath, scope.homeDirectory);
      const fileLinkMeta = resolveMarkdownFileLinkMeta(
        expandedPath,
        scope.cwd,
        scope.cwd,
        scope.homeDirectory ?? undefined,
      );
      if (fileLinkMeta !== null) {
        const label = nodeToPlainText(children);
        const start = node?.position?.start.offset;
        const end = node?.position?.end.offset;
        const source = start !== undefined && end !== undefined ? scope.text.slice(start, end) : "";
        const isExplicitMarkdownLink = source.startsWith("[") && source.includes("](");
        const copyMarkdown = isExplicitMarkdownLink
          ? source
          : `[${(label || fileLinkMeta.basename).replace(/[\\[\]]/g, "\\$&")}](${href})`;
        const chipHref = hostPath !== href ? href : expandedPath;
        const chip = (
          <TreeChatFileChip
            markdown={`[](<${linkDestination(chipHref)}>)`}
            cwd={scope.cwd}
            threadRef={scope.threadRef}
          />
        );
        const normalizedLabel = expandHomeRelativePath(
          hostFileLinkLabel(label, scope.hostFileOrigins),
          scope.homeDirectory,
        );
        const linkChip = isMarkdownFileLinkLabel(
          normalizedLabel,
          expandedPath,
          knownPosixFileRoots(scope.cwd, scope.homeDirectory),
        ) ? (
          <span data-markdown-copy={copyMarkdown}>{chip}</span>
        ) : (
          <span data-markdown-copy={copyMarkdown}>
            <span className="whitespace-normal">{children} </span>
            {chip}
          </span>
        );
        return (
          <VerifiedFileLink
            environmentId={scope.threadRef.environmentId}
            cwd={scope.cwd}
            fileLinkMeta={fileLinkMeta}
            fallback={
              <span data-markdown-copy={isExplicitMarkdownLink ? source : undefined}>
                {label ? children : href}
              </span>
            }
          >
            {linkChip}
          </VerifiedFileLink>
        );
      }
    }

    if (!isSafeExternalHref(href)) {
      return <span>{children}</span>;
    }
    return (
      <a
        {...props}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onPointerDown={stopCardPropagation}
        onMouseUp={stopCardPropagation}
        onClick={(event) => {
          event.stopPropagation();
          props.onClick?.(event);
        }}
      >
        <TreeChatInsideLinkContext value>{children}</TreeChatInsideLinkContext>
      </a>
    );
  },
  code: function TreeChatCode({ node, children, ...props }) {
    const scope = use(TreeChatMarkdownContext);
    const inlineCode = <code {...props}>{children}</code>;
    if (scope.threadRef !== undefined && node?.properties?.dataInlineCode != null) {
      const codeText = nodeToPlainText(children);
      const expanded = expandHomeRelativePath(codeText, scope.homeDirectory);
      const fileLinkMeta = resolveInlineCodeFileLinkMeta(
        expanded,
        scope.cwd,
        scope.cwd,
        scope.homeDirectory ?? undefined,
      );
      if (fileLinkMeta !== null) {
        return (
          <VerifiedFileLink
            environmentId={scope.threadRef.environmentId}
            cwd={scope.cwd}
            fileLinkMeta={fileLinkMeta}
            fallback={inlineCode}
          >
            <TreeChatFileChip
              markdown={codeSpan(expanded)}
              cwd={scope.cwd}
              threadRef={scope.threadRef}
            />
          </VerifiedFileLink>
        );
      }
    }
    return inlineCode;
  },
  img: function TreeChatImage({ node, title, src, alt }) {
    const scope = use(TreeChatMarkdownContext);
    const interaction = use(TreeChatRichInteractionContext);
    const insideLink = use(TreeChatInsideLinkContext);
    const rawSrc = typeof src === "string" ? src.trim() : "";
    const altText = typeof alt === "string" ? alt.trim() : "";
    const markdownTitle = node?.properties?.dataMarkdownTitle;
    const rawTitle = typeof markdownTitle === "string" ? markdownTitle : title;
    const captionText = (typeof rawTitle === "string" ? rawTitle.trim() : "") || altText;
    if (rawSrc.length === 0) {
      return altText.length > 0 ? <span>{altText}</span> : null;
    }

    const hostNormalized = hostFileLinkHref(rawSrc, scope.hostFileOrigins);
    const expanded = expandHomeRelativePath(hostNormalized, scope.homeDirectory);
    const imageSource = classifyMarkdownImageSource(expanded, scope.cwd);
    const mediaKind = mediaKindFromPath(expanded);

    if (
      shouldRenderMarkdownImageAsFileLink(imageSource, mediaKind) &&
      scope.threadRef !== undefined &&
      !insideLink
    ) {
      const fileLinkMeta = resolveMarkdownFileLinkMeta(
        expanded,
        scope.cwd,
        scope.cwd,
        scope.homeDirectory ?? undefined,
      );
      if (fileLinkMeta !== null) {
        return (
          <VerifiedFileLink
            environmentId={scope.threadRef.environmentId}
            cwd={scope.cwd}
            fileLinkMeta={fileLinkMeta}
            fallback={<span>{altText || rawSrc}</span>}
          >
            <TreeChatFileChip
              markdown={`[](<${linkDestination(expanded)}>)`}
              cwd={scope.cwd}
              threadRef={scope.threadRef}
            />
          </VerifiedFileLink>
        );
      }
    }

    if (imageSource._tag === "Direct") {
      return (
        <TreeChatEmbeddedImage
          src={imageSource.uri}
          alt={altText}
          caption={captionText}
          insideLink={insideLink}
          onPreview={interaction.onPreviewImage}
          onQuote={scope.onQuote}
          onShowTooltip={interaction.onShowTooltip}
          onHideTooltip={interaction.onHideTooltip}
        />
      );
    }

    if (imageSource._tag === "WorkspaceFile" && scope.threadRef !== undefined) {
      return (
        <TreeChatAssetEmbeddedImage
          threadRef={scope.threadRef}
          path={imageSource.path}
          hostOnly={imageSource.relative === true}
          fragment={markdownImageSourceFragment(expanded)}
          alt={altText}
          caption={captionText}
          insideLink={insideLink}
          onPreview={interaction.onPreviewImage}
          onQuote={scope.onQuote}
          onShowTooltip={interaction.onShowTooltip}
          onHideTooltip={interaction.onHideTooltip}
        />
      );
    }

    return <TreeChatImageFallback alt={altText || captionText} />;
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
    const scope = use(TreeChatMarkdownContext);
    const interaction = use(TreeChatRichInteractionContext);
    const codeBlock = extractCodeBlock(children);
    if (!codeBlock) {
      return <pre {...props}>{children}</pre>;
    }
    const language = extractFenceLanguage(codeBlock.className);
    const fenceTitle = extractFenceTitle(extractPreCodeMeta(node, scope.text));

    if (isRichJsonFenceLanguage(language)) {
      const richBlock = parseTreeChatRichBlock(codeBlock.code);
      if (richBlock !== null) {
        return <TreeChatRichBlockView block={richBlock} onQuote={scope.onQuote} />;
      }
    }

    if (isDiffFenceLanguage(language)) {
      const diffBlock = parseDiffFenceBlock(codeBlock.code, fenceTitle);
      if (diffBlock !== null) {
        return <TreeChatRichBlockView block={diffBlock} onQuote={scope.onQuote} />;
      }
    }

    const fallbackPre = <pre {...props}>{children}</pre>;
    const highlightedCode = (
      <RenderErrorBoundary
        resetKeys={[codeBlock.code, language, scope.diffThemeName]}
        fallback={fallbackPre}
      >
        <Suspense fallback={fallbackPre}>
          <SuspenseShikiCodeBlock
            className={codeBlock.className}
            code={codeBlock.code}
            themeName={scope.diffThemeName}
            isStreaming={false}
          />
        </Suspense>
      </RenderErrorBoundary>
    );

    if (language === "mermaid") {
      return (
        <div
          data-slot="tree-chat-mermaid-block"
          onPointerDown={stopCardPropagation}
          onMouseUp={stopCardPropagation}
          onClick={stopCardPropagation}
        >
          <MarkdownMermaidCodeBlock
            code={codeBlock.code}
            language={language}
            fenceTitle={fenceTitle}
            theme={scope.resolvedTheme}
            isStreaming={false}
            onExpand={(src) =>
              interaction.onPreviewImage({
                src,
                alt: fenceTitle ?? "Mermaid diagram",
                caption: fenceTitle ?? undefined,
              })
            }
          >
            {highlightedCode}
          </MarkdownMermaidCodeBlock>
        </div>
      );
    }

    return (
      <MarkdownCodeBlock
        code={codeBlock.code}
        language={language}
        fenceTitle={fenceTitle}
        theme={scope.resolvedTheme}
        isStreaming={false}
      >
        {highlightedCode}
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
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly cwd?: string | undefined;
  readonly onQuote?: ((quoteText: string) => void) | undefined;
  readonly className?: string;
}) {
  const role = props.role ?? "assistant";
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const mathEnabled = useClientSettings((settings) => settings.mathRenderingEnabled);
  const environmentId = props.threadRef?.environmentId ?? null;
  const hostFileOrigins = useHostFileOrigins(environmentId);
  const homeDirectory = useHostHomeDirectory(environmentId);
  const renderer = getTreeChatMarkdownRenderer(role, mathEnabled);
  const entry = renderer.parse(props.text);
  renderer.remember(entry);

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
    <TreeChatMarkdownContext
      value={{
        text: props.text,
        resolvedTheme,
        diffThemeName,
        threadRef: props.threadRef,
        cwd: props.cwd,
        hostFileOrigins,
        homeDirectory,
        onQuote: props.onQuote,
      }}
    >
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
    </TreeChatMarkdownContext>
  );
});
