import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { ARCHIVE_ENTRY_MAX_BYTES } from "@t3tools/client-runtime/zip/bounded-zip";
import type { ZipEntry } from "@t3tools/client-runtime/zip/tree";
import { filePreviewDelimiter, parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { decodeFilePreviewText, filePreviewKind } from "@t3tools/shared/filePreview";
import { msg } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";
import { useRoute } from "nitro-ui-navigation";
import { ScrollView, ScrollViewContent, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Button } from "../../ui/Button.tsx";
import { type MenuItem, NavigationBar } from "../../ui/NavigationBar.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { shareFile } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { Markdown } from "../markdown/Markdown.tsx";
import { DelimitedFilePreview } from "./DelimitedFilePreview.tsx";
import { FittedImage, openElsewhereHint } from "./FilePreviews.tsx";
import { SourceView } from "./SourceView.tsx";
import { SvgFilePreview } from "./SvgFilePreview.tsx";

interface OpenZipArchive {
  readonly archiveName: string;
  readonly entries: ReadonlyMap<string, ZipEntry>;
}

const openZipArchives = new Map<string, OpenZipArchive>();
const zipArchiveListeners = new Set<() => void>();

function notifyZipArchiveListeners(): void {
  for (const listener of zipArchiveListeners) listener();
}

function subscribeZipArchives(listener: () => void): () => void {
  zipArchiveListeners.add(listener);
  return () => {
    zipArchiveListeners.delete(listener);
  };
}

/** Registers an open ZIP archive for pushed `ZipEntryScreen` routes and returns its unregister cleanup. */
export function registerZipArchive(archiveId: string, archive: OpenZipArchive): () => void {
  openZipArchives.set(archiveId, archive);
  notifyZipArchiveListeners();
  return () => {
    if (openZipArchives.get(archiveId) !== archive) return;
    openZipArchives.delete(archiveId);
    notifyZipArchiveListeners();
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += alphabet[(triple >> 18) & 63];
    out += alphabet[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? alphabet[(triple >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? alphabet[triple & 63] : "=";
  }
  return out;
}

/** Pushed screen for a single entry inside a ZIP archive so native Back and swipe-back return to the archive listing. */
export function ZipEntryScreen() {
  const { archiveId, path, title } = useRoute().params as DetailRoutes["ZipEntry"];
  const theme = useTheme();
  const m = useMessages();
  const archive = useSyncExternalStore(
    subscribeZipArchives,
    () => openZipArchives.get(archiveId),
    () => openZipArchives.get(archiveId),
  );
  const entry = archive?.entries.get(path);

  if (archive === undefined || entry === undefined) {
    return (
      <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar title={{ text: title }} />
        <ListMessage icon="doc" title={m(msg("File unavailable"))} />
      </View>
    );
  }
  return <ZipEntryContent archiveName={archive.archiveName} entry={entry} />;
}

function ZipEntryContent(props: { readonly archiveName: string; readonly entry: ZipEntry }) {
  const { entry } = props;
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const insets = useSafeArea("left", "right");
  const [rendered, setRendered] = useState(true);
  const kind = filePreviewKind({ name: entry.name, mimeType: entry.mimeType });
  const isSvg = /\.svg$/i.test(entry.name) || entry.mimeType === "image/svg+xml";
  const isText = kind === "text" || kind === "markdown" || kind === "html" || isSvg;
  const tooBig = entry.sizeBytes > ARCHIVE_ENTRY_MAX_BYTES;
  const decoded = (() => {
    if (tooBig || !isText) return null;
    try {
      return decodeFilePreviewText(entry.bytes);
    } catch {
      return null;
    }
  })();
  const delimiter = filePreviewDelimiter({ name: entry.name, mimeType: entry.mimeType });
  const table =
    decoded && delimiter
      ? parseDelimitedPreview(decoded.text, delimiter, { inputComplete: !decoded.truncated })
      : null;
  const hasRenderedMode = kind === "markdown" || table !== null || isSvg;
  const showsSource = decoded !== null && (!hasRenderedMode || !rendered);

  const menu: MenuItem[] = [
    ...(hasRenderedMode
      ? [
          {
            id: "preview",
            title: m(msg({ context: "file view mode" })`Preview`),
            icon: "eye",
            selected: rendered,
            onPress: () => setRendered(true),
          },
          {
            id: "source",
            title: m(msg({ context: "file view mode, raw source text" })`Source`),
            icon: "doc.text",
            selected: !rendered,
            onPress: () => setRendered(false),
          },
        ]
      : []),
    {
      id: "copy-path",
      title: m(msg("Copy path")),
      icon: "doc.on.doc",
      onPress: () => copyText(entry.path),
    },
    {
      id: "share",
      title: m(msg("Share")),
      icon: "square.and.arrow.up",
      onPress: () => void shareFile(entry.bytes, entry.name),
    },
  ];

  return (
    <View
      layout={{ flex: 1 }}
      style={{ background: showsSource ? theme.codeBackground : theme.screen }}
    >
      <NavigationBar
        title={{
          text: entry.name,
          subtitle: `${props.archiveName} · ${formatAttachmentSize(entry.sizeBytes, m, locale)}`,
        }}
        menu={{ title: m(msg("File actions")), items: menu }}
      />

      {tooBig ? (
        <ListMessage
          icon="doc"
          title={m(msg("Too large to browse here"))}
          detail={m(
            msg`Previews stop at ${{ size: formatAttachmentSize(ARCHIVE_ENTRY_MAX_BYTES, m, locale) }}. Save the file to open it in another app.`,
          )}
        />
      ) : kind === "image" && !isSvg ? (
        <FittedImage url={`data:${entry.mimeType};base64,${bytesToBase64(entry.bytes)}`} />
      ) : decoded !== null ? (
        isSvg && rendered ? (
          <SvgFilePreview svg={decoded.text} />
        ) : table !== null && rendered ? (
          <DelimitedFilePreview table={table} />
        ) : kind === "markdown" && rendered ? (
          <ScrollView>
            <ScrollViewContent
              layout={{
                paddingTop: 12,
                paddingBottom: 32,
                paddingLeft: insets.left + 16,
                paddingRight: insets.right + 16,
              }}
            >
              <Markdown text={decoded.text} />
            </ScrollViewContent>
          </ScrollView>
        ) : (
          <SourceView
            path={entry.name}
            contents={decoded.text}
            wordWrap={false}
            {...(decoded.truncated
              ? { notice: m(msg("Preview limited to the first 1 MB of this file.")) }
              : {})}
          />
        )
      ) : (
        <View layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12 }}>
          <ListMessage
            icon="doc"
            title={m(msg("Preview not available here"))}
            detail={openElsewhereHint(m)}
          />
          <View layout={{ flexDirection: "row", gap: 10 }}>
            <Button
              label={m(msg("Share"))}
              tone="primary"
              onPress={() => void shareFile(entry.bytes, entry.name)}
            />
            <Button
              label={m(msg("Copy path"))}
              tone="secondary"
              onPress={() => copyText(entry.path)}
            />
          </View>
        </View>
      )}
    </View>
  );
}
