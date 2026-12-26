// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads one binary test fixture.
import * as NodeFS from "node:fs";
import JSZip from "jszip";
import { openRtf, openNotebook, openDocument } from "./extendedDocumentPreview";
import { openEpub } from "./epubPreview";
import { unlockOpenDocument } from "./openDocumentEncryption";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { describe, expect, it, vi } from "vite-plus/test";
import { buildFileReviewComment } from "~/reviewCommentContext";
import {
  remapFileCommentAnnotations,
  restoreFileCommentAnnotations,
} from "./fileCommentAnnotations";
import { resolveEditorSelectedLineRange } from "./FileSelectionToolbar";
import {
  resolveFilePreviewPath,
  shouldShowFileExplorer,
  workspaceAssetResource,
} from "./filePreviewMode";

describe("file comment annotations", () => {
  it("restores this file's comments under their last line, without quotes", () => {
    const comment = (id: string, filePath: string, startLine: number, text: string) =>
      buildFileReviewComment({ id, filePath, startLine, endLine: 3, text, contents: "a\nb\nc\n" });

    expect(
      restoreFileCommentAnnotations(
        [
          comment("range", "a.ts", 1, "First"),
          comment("quote", "a.ts", 3, ""),
          comment("other-file", "b.ts", 3, "Elsewhere"),
          { ...comment("diff", "a.ts", 3, "In a diff"), sectionId: "turn:1" },
          comment("single", "a.ts", 3, "Second"),
          { ...comment("changed", "a.ts", 3, "Code changed"), diff: "old" },
        ],
        "a.ts",
        "a\nb\nc\n",
      ),
    ).toEqual([
      {
        lineNumber: 3,
        metadata: {
          entries: [
            {
              id: "range",
              kind: "comment",
              startLine: 1,
              endLine: 3,
              text: "First",
            },
            {
              id: "single",
              kind: "comment",
              startLine: 3,
              endLine: 3,
              text: "Second",
            },
          ],
        },
      },
    ]);
  });

  it("keeps an annotation range attached when Pierre remaps its anchor line", () => {
    expect(
      remapFileCommentAnnotations([
        {
          lineNumber: 20,
          metadata: {
            entries: [
              {
                id: "comment-1",
                kind: "comment",
                startLine: 7,
                endLine: 16,
                text: "Keep this guarded.",
              },
            ],
          },
        },
      ]),
    ).toEqual([
      {
        lineNumber: 20,
        metadata: {
          entries: [
            {
              id: "comment-1",
              kind: "comment",
              startLine: 11,
              endLine: 20,
              text: "Keep this guarded.",
            },
          ],
        },
      },
    ]);
  });
});

describe("resolveFilePreviewPath", () => {
  it.each([
    ["/repo/project", null],
    ["/repo/project/src/main.ts", "/repo/project/src/main.ts"],
  ])("opens %s in the appropriate workspace surface", (path, expected) => {
    const relativePath = resolveFilePreviewPath(path, "/repo/project");
    expect(relativePath).toBe(expected);
    if (expected === null) {
      expect(
        shouldShowFileExplorer({ relativePath, explorerOpen: false, attachmentOpen: false }),
      ).toBe(true);
    }
  });
});

describe("workspaceAssetResource", () => {
  const input = {
    kind: "workspace-file" as const,
    threadRef: {
      environmentId: "env" as ScopedThreadRef["environmentId"],
      threadId: "thread-1" as ScopedThreadRef["threadId"],
    },
    workspaceRoot: "/repo",
    absolutePath: "/repo/docs/index.html",
  };

  // regression: #21067 images outside the workspace load through the host media resource
  it("serves a file outside the workspace as host media and keeps workspace files on workspace access", () => {
    expect(
      workspaceAssetResource({ ...input, absolutePath: "/tmp/screenshots/shot.png", draft: false }),
    ).toEqual({ _tag: "media-file", threadId: "thread-1", path: "/tmp/screenshots/shot.png" });
    expect(workspaceAssetResource({ ...input, draft: false })).toEqual({
      _tag: "workspace-file",
      threadId: "thread-1",
      path: "/repo/docs/index.html",
    });
  });

  it("names the workspace root for a draft, which the server cannot resolve from a thread", () => {
    expect(workspaceAssetResource({ ...input, draft: true })).toEqual({
      _tag: "draft-workspace-file",
      cwd: "/repo",
      path: "/repo/docs/index.html",
    });
    expect(
      workspaceAssetResource({ ...input, absolutePath: "/tmp/screenshots/shot.png", draft: true }),
    ).toEqual({ _tag: "draft-workspace-file", cwd: "/repo", path: "/tmp/screenshots/shot.png" });
  });
});

describe("document preview contents", () => {
  const bytes = (text: string) => new TextEncoder().encode(text).buffer;

  it("decodes rich text formatting and Unicode without showing hidden destinations", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi{\fonttbl{\f0 Hidden font;}}Hello \b bold\b0\par Unicode: \u945?{\*\unknown hidden\_\emspace\zwj}{\field{\*\fldinst HYPERLINK "https://example.com"}{\fldrslt visible}}}`,
      ),
    );
    expect(result.type).toBe("document");
    if (result.type !== "document") throw new Error("Expected document");
    const html = result.pages[0]!.html;
    expect(html.replaceAll(/<[^>]*>/g, "")).toBe("Hello boldUnicode: αvisible");
    expect(html).toContain("<strong>");
    expect(html).not.toContain("https:");

    const lateTableProperties = openRtf(
      bytes(
        String.raw`{\rtf1\trowd\cellx2000\pard A\'0aB\line C{\v\footnote hidden}\intbl\par D\u10?E\cell\row F\'0a{\b G}\line H\pard\par}`,
      ),
    );
    if (lateTableProperties.type !== "document") throw new Error("Expected document");
    expect(lateTableProperties.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>A B C D E\t<br>F\n<strong>G</strong><br>H<br></p>",
    );

    const scripts = openRtf(
      bytes(
        String.raw`{\rtf1\ansi{\strike old} x\super 2\nosupersub+H\sub 2\nosupersub O \strike\super both\plain  reset}`,
      ),
    );
    if (scripts.type !== "document") throw new Error("Expected document");
    expect(scripts.pages[0]!.html).toBe(
      "<p data-rtf-whitespace><s>old</s> x<sup>2</sup>+H<sub>2</sub>O <sup><s>both</s></sup> reset</p>",
    );
  });

  it("reads saved notebook cells and preferred outputs without executing code", () => {
    const result = openNotebook(
      bytes(
        JSON.stringify({
          nbformat: 4,
          metadata: { language_info: { name: "python" } },
          cells: [
            { cell_type: "markdown", source: ["# Results"] },
            {
              cell_type: "code",
              source: ["print(42)"],
              outputs: [
                { output_type: "stream", text: ["\u001b[", "32m42\u001b[0m\n"] },
                { data: { "text/html": ["<b>Results</b>"], "text/plain": ["Results"] } },
                {
                  data: {
                    "image/svg+xml": ['<svg xmlns="http://www.w3.org/2000/svg">', "<g/></svg>"],
                    "text/plain": "<graphviz.graphs.Digraph>",
                  },
                },
                {
                  data: {
                    "image/svg+xml": '<svg xmlns="http://www.w3.org/2000/svg"><g>',
                    "text/plain": "cut-off SVG label",
                  },
                },
                {
<<<<<<< 987a6259e56d0d3a1b678af93bd874ee4797c7e2
                  output_type: "error",
                  ename: "ZeroDivisionError",
                  evalue: "division by zero",
                  traceback: [],
                },
=======
                  data: {
                    "text/plain": "<IPython.core.display.Markdown object>",
                    "text/markdown": "**saved markdown**",
                  },
                },
                {
                  data: {
                    "text/plain": "<IPython.core.display.Markdown object>",
                    "text/markdown": " ",
                  },
                },
                {
                  data: {
                    "text/plain": "<IPython.core.display.Markdown object>",
                    "text/markdown": "a".repeat(256_001),
                  },
                },
                { data: { "text/plain": "", "text/markdown": "**ready**" } },
                {
                  data: {
                    "text/plain":
                      "\u001b[0m\u001b[2K\u001b[?25l\u001b]0;title\u0007\u001b]0;title\u001b\\",
                    "text/markdown": "ANSI fallback",
                  },
                },
                { output_type: "stream", name: "stdout", text: "Status: 10%" },
                { output_type: "stream", name: "stdout", text: ["\r", "Status: Done\n"] },
                { output_type: "stream", name: "stderr", text: "\rDiagnostic" },
                { output_type: "stream", name: "stdout", text: "Keep this" },
                { output_type: "display_data", data: { "text/plain": "Saved result" } },
                { output_type: "stream", name: "stdout", text: "\rNext" },
                {
                  output_type: "display_data",
                  data: { "text/plain": "\u001b]0;Analysis\u0007Finished\u001b]2;x\u001b\\" },
                },
                { output_type: "stream", name: "stdout", text: "\u001b]0;Run\u0007Streamed" },
>>>>>>> f6e88cec570e68c61ae2a178e55cf62408adc2e8
              ],
            },
          ],
        }),
      ),
    );
    expect(result).toEqual({
      type: "notebook",
      language: "python",
      cells: [
        { kind: "markdown", source: "# Results", outputs: [] },
        {
          kind: "code",
          source: "print(42)",
          outputs: [
            { kind: "text", text: "42\n" },
<<<<<<< 987a6259e56d0d3a1b678af93bd874ee4797c7e2
=======
            { kind: "text", text: "100%|##########|\ndone\nX ready\n" },
>>>>>>> f6e88cec570e68c61ae2a178e55cf62408adc2e8
            { kind: "html", text: "<b>Results</b>" },
            {
              kind: "image",
              text: `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>')}`,
              fallback: "<graphviz.graphs.Digraph>",
            },
            { kind: "text", text: "cut-off SVG label" },
<<<<<<< 987a6259e56d0d3a1b678af93bd874ee4797c7e2
            { kind: "text", text: "ZeroDivisionError: division by zero" },
=======
            { kind: "text", text: "| a |\n|---|" },
            { kind: "text", text: "plain wins" },
            { kind: "text", text: "**saved markdown**" },
            { kind: "text", text: "<IPython.core.display.Markdown object>" },
            { kind: "text", text: "<IPython.core.display.Markdown object>" },
            { kind: "text", text: "**ready**" },
            { kind: "text", text: "ANSI fallback" },
            { kind: "text", text: "Status: Done\n" },
            { kind: "text", text: "Diagnostic" },
            { kind: "text", text: "Keep this" },
            { kind: "text", text: "Saved result" },
            { kind: "text", text: "Next" },
            { kind: "text", text: "Finished" },
            { kind: "text", text: "Streamed" },
>>>>>>> f6e88cec570e68c61ae2a178e55cf62408adc2e8
          ],
        },
      ],
    });
    expect(() => openNotebook(bytes('{"nbformat":3,"cells":[]}'))).toThrow(
      expect.objectContaining({ code: "notebook-unsupported" }),
    );
    expect(() =>
      openNotebook(
        bytes(JSON.stringify({ nbformat: 4, cells: Array.from({ length: 501 }, () => ({})) })),
      ),
    ).toThrow(expect.objectContaining({ code: "notebook-unsupported" }));
  });

  it("bounds repeated OpenDocument spreadsheet cells and keeps sheet names and values", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Budget"><table:table-row table:number-rows-repeated="999999999"><table:table-cell table:number-columns-repeated="999999999"><text:p>Research<text:s text:c="0"/> &amp; design</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "ods");
    expect(result.type).toBe("ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.name).toBe("Budget");
    expect(result.sheets[0]!.truncated).toBe(true);
    expect(result.sheets[0]!.rows).toHaveLength(500);
    expect(result.sheets[0]!.rows[0]).toHaveLength(50);
    expect(result.sheets[0]!.rows[0]![0]).toBe("Research & design");
    for (const invalid of ['table:number-columns-repeated="0"', 'text:c=""', 'text:c="-1"']) {
      const cell = invalid.startsWith("text:")
        ? `<table:table-cell><text:p>A<text:s ${invalid}/>B</text:p></table:table-cell>`
        : `<table:table-cell ${invalid}><text:p>A</text:p></table:table-cell>`;
      archive.file(
        "content.xml",
        `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Budget"><table:table-row>${cell}</table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`,
      );
      await expect(openDocument(archive, "ods")).rejects.toMatchObject({
        code: "repeated-content-invalid",
      });
    }
  });

  it("leaves out ODP objects on a layer hidden on screen", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"';
    const frame = (layer: string, words: string) =>
      `<draw:frame draw:layer="${layer}"><draw:text-box><text:p>${words}</text:p></draw:text-box></draw:frame>`;
    const archive = new JSZip()
      .file(
        "styles.xml",
        `<office:document-styles ${ns}><office:styles/><office:master-styles><draw:layer-set><draw:layer draw:name="layout"/><draw:layer draw:name="Draft" draw:display="none"/><draw:layer draw:name="HandoutLayer" draw:display="printer"/></draw:layer-set></office:master-styles></office:document-styles>`,
      )
      .file(
        "content.xml",
        `<office:document-content ${ns}><office:body><office:presentation><draw:page draw:name="page1">${frame("layout", "Visible slide text")}${frame("Draft", "Draft note")}${frame("HandoutLayer", "Printed handout only")}</draw:page></office:presentation></office:body></office:document-content>`,
      );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages.map((page) => page.html)).toEqual(["<p>Visible slide text</p>"]);
  });

  it("reads odt text and rejects unsupported XML", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>Field<text:s text:c="0"/> notes<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body>\n  <text:p>Sourced on site</text:p></text:note-body></text:note> today</text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    expect(result.type).toBe("document");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Field notes<sup>1</sup> today</p><hr><p><sup>1</sup>Sourced on site</p>",
    );
    for (const source of [
      '<!DOCTYPE x [<!ENTITY external SYSTEM "file:///etc/passwd">]><x>&external;</x>',
      '<html><body><p title="<!--">x</p><!DOCTYPE x [<!ENTITY e "boom">]><b title="-->">&e;</b></body></html>',
      '<html><body><p title="<![CDATA[">x</p><!DOCTYPE x [<!ENTITY e "boom">]><b title="]]>">&e;</b></body></html>',
      '<!DOC<!DOCTYPE a>TYPE x [<!EN<!DOCTYPE a>TITY e "boom">]><x>&e;</x>',
      '<?test <![CDATA[ ?><!DOCTYPE html [<!ENTITY e "boom">]><html><body><pre><![CDATA[x]]></pre></body></html>',
      '<?test <!-- ?><!DOCTYPE html [<!ENTITY e "boom">]><html><body><!-- x --></body></html>',
      "<html><body>" + "<!--".repeat(80_000) + "</body></html>",
      "<html><body>" + "<![CDATA[".repeat(80_000) + "</body></html>",
      '<html><body><p prototype="x">x</p></body></html>',
    ]) {
      archive.file("content.xml", source);
      await expect(openDocument(archive, "odt")).rejects.toMatchObject({ code: "xml-invalid" });
    }
  });

  it("leaves the code of an ODT script field out of the preview", async () => {
    // Writer saves Insert > Field > Script with its code inline, and shows only a field mark, not the code.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:script="urn:oasis:names:tc:opendocument:xmlns:script:1.0"><office:body><office:text><text:p>Total <text:script script:language="JavaScript">alert(1)</text:script>end.</text:p><text:p><text:script script:language="JavaScript">alert(2)</text:script></text:p><text:p>Below</text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p>Total end.</p><p><br></p><p>Below</p>");
  });

  it("reads EPUB stylesheets with many comments before a malformed @namespace without backtracking", async () => {
    const css = `@namespace x "urn:x";${"/* a */ ".repeat(3000)}@namespace`;
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        '<html><head><link rel="stylesheet" href="book.css"/></head><body><p>Text</p></body></html>',
      )
      .file("book.css", css);
    const page = await (await openEpub(archive)).page(0);
    expect(page.styles).toEqual([{ css, media: "" }]);
  });

  it("keeps EPUB data URL images and fonts that declare MIME parameters", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><head><link rel="stylesheet" href="book.css"/></head><body><img alt="Kept" src="data:image/png;charset=utf-8;base64,${png}"/><img alt="Not base64" src="data:image/png;charset=utf-8,${png}"/><img alt="SVG" src="data:image/svg+xml;charset=utf-8;base64,PHN2Zz4="/></body></html>`,
      )
      .file(
        "book.css",
        '@font-face{src:url("data:font/woff2;charset=utf-8;base64,d09GMgAAAAAAAAAA")}',
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(1);
    expect(page.html).toContain(`alt="Kept" src="${page.assets[0]}"`);
    expect(page.html).toContain("Not base64SVG");
    expect(page.styles).toEqual([
      { css: '@font-face{src:url("data:font/woff2;base64,d09GMgAAAAAAAAAA")}', media: "" },
    ]);
    URL.revokeObjectURL(page.assets[0]!);
  });

  it("keeps EPUB audio and video sources given as data URLs", async () => {
    const wav = Buffer.from("524946462400000057415645", "hex").toString("base64");
    const mp4 = Buffer.from("000000106674797069736f6d00000000", "hex").toString("base64");
    const m4a = Buffer.from("00000010667479704d34412000000000", "hex").toString("base64");
    const ogg = Buffer.from("4f67675300020000", "hex").toString("base64");
    const webm = Buffer.from("1a45dfa39f42868101", "hex").toString("base64");
    const mp3 = Buffer.from("49443303000000000000", "hex").toString("base64");
    const mp3Frame = Buffer.from("fffb9000", "hex").toString("base64");
    const webp = Buffer.from("524946462400000057454250", "hex").toString("base64");
    const archive = new JSZip()
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      )
      .file(
        "book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
      )
      .file(
        "one.xhtml",
        `<html><body>
          <audio id="direct" src="data:audio/wav;base64,${wav}"></audio>
          <audio id="source"><source src="data:audio/x-wav;base64,${wav}" type="audio/wave"/><source src='data:audio/ogg; codecs="opus";base64,${ogg}'/><source src="data:audio/webm;base64,${webm}"/><source src="data:audio/mp3;base64,${mp3}"/><source src="data:audio/mpeg;base64,${mp3Frame}"/><source src="data:audio/x-m4a;base64,${m4a}"/><source src="data:audio/wav;base64,${webp}"/><source src="data:audio/wav;base64,${mp4}"/><source src="data:text/html;base64,PGI+eDwvYj4="/><source src="data:audio/wav,RIFF0000WAVE"/></audio>
          <video id="clip" src="data:video/mp4;codecs=avc1.42E01E%2Cmp4a.40.2;base64,${mp4}"><source src="data:video/webm;base64,${webm}"/></video>
        </body></html>`,
      );
    const page = await (await openEpub(archive)).page(0);
    expect(page.assets).toHaveLength(9);
    expect(page.html).toContain(`<audio id="direct" src="${page.assets[0]}" controls></audio>`);
    expect(page.html).toContain(`<source type="audio/wav" src="${page.assets[1]}">`);
    expect(page.html).toContain(
      `<video id="clip" src="${page.assets[7]}" controls playsinline><source src="${page.assets[8]}"></video>`,
    );
    expect(page.html.match(/<source\b/g)).toHaveLength(7);
    const types = await Promise.all(
      page.assets.map(async (url) => (await fetch(url)).headers.get("Content-Type")),
    );
    expect(types).toEqual([
      "audio/wav",
      "audio/wav",
      "audio/ogg",
      "audio/webm",
      "audio/mpeg",
      "audio/mpeg",
      "audio/mp4",
      "video/mp4",
      "video/webm",
    ]);
    for (const url of page.assets) URL.revokeObjectURL(url);
  });

  it("reads EPUB chapters in spine order and removes active and remote content", async () => {
    const reversedList = '<ol reversed="reversed"><li>First</li><li>Second</li><li>Third</li></ol>';
    const metadata = Buffer.alloc(65_537);
    metadata.set([0xff, 0xe2, 0xff, 0xff]);
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      ...Array.from({ length: 5 }, () => metadata),
      Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 35, 0, 33]),
    ]);
    const archive = new JSZip()
      .file("Book/logo.jpg", jpeg)
      .file(
        "META-INF/container.xml",
        '<container><rootfiles><rootfile full-path="Book/book.opf"/></rootfiles></container>',
      )
      .file(
        "Book/book.opf",
        '<package><manifest><item id="a" href="one.xhtml" media-type="application/xhtml+xml"/><item id=" b " href="two&amp;&#x26;&#38;.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref=" b "/><itemref idref=" a "/></spine></package>',
      )
      .file(
        "Book/one.xhtml",
        `<html><head><title>${"a".repeat(119)}🚀</title></head><body><h1>First chapter</h1>${reversedList}<img src="cover.png" alt="Cover"/><img src="logo.jpg" alt="Logo"/><img src="https://example.com/tracker.png"/><script>alert(1)</script><style>@import "https://example.com/style.css";</style></body></html>`,
      )
      .file(
        "Book/two&&&.xhtml",
        '<?xml-stylesheet href="a<b.css"?><!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd"><html><head><title>Second</title></head><body><h1>Second chapter</h1><p>A&nbsp;B &copy; &mdash; &NotEqualTilde; &amp;lt;</p><p>Run <tt>make install</tt> with <acronym title="GNU Compiler Collection">GCC</acronym>.</p><center><p>Archive <strike>draft</strike> edition</p></center><pre><![CDATA[Use &amp; and &lt; literally]]></pre><pre><![CDATA[<!DOCTYPE html><!ENTITY author "Ada">]]></pre><!-- <!ENTITY note "x"> --><img src="cover.png" alt="&lt; &copy; &NotEqualTilde;"/></body></html>',
      )
      .file(
        "Book/cover.png",
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
    const book = await openEpub(archive);
    const first = await book.page(0);
    const second = await book.page(1);
    expect([first.title, second.title]).toEqual(["Second", "a".repeat(119)]);
    expect(first.html).toContain("A\u00a0B © — ≂̸ &amp;lt;");
    expect(first.html).toContain(
      '<p>Run <tt>make install</tt> with <acronym title="GNU Compiler Collection">GCC</acronym>.</p>',
    );
    expect(first.html).toContain("<center><p>Archive <strike>draft</strike> edition</p></center>");
    expect(first.html).toContain("<pre>Use &amp;amp; and &amp;lt; literally</pre>");
    expect(first.html).toContain(
      "<pre>&lt;!DOCTYPE html&gt;&lt;!ENTITY author &quot;Ada&quot;&gt;</pre>",
    );
    expect(first.html).toContain('alt="&lt; © ≂̸"');
    expect(second.html).toContain(reversedList);
    expect(second.html).toContain(`src="${second.assets[0]}"`);
    expect(second.html).toContain(`alt="Logo" src="${second.assets[1]}"`);
    const image = await fetch(second.assets[0]!);
    expect(image.headers.get("Content-Type")).toBe("image/png");
    for (const url of [...first.assets, ...second.assets]) URL.revokeObjectURL(url);
    expect(second.html).not.toMatch(/https:|script|alert/);
  });
});

describe("resolveEditorSelectedLineRange", () => {
  it("converts single, multi-line, trailing-column-0, backward, and multi selections", () => {
    expect(resolveEditorSelectedLineRange(undefined, 10)).toBeNull();
    expect(
      resolveEditorSelectedLineRange(
        [{ start: { line: 2, character: 4 }, end: { line: 2, character: 4 } }],
        10,
      ),
    ).toBeNull();
    expect(
      resolveEditorSelectedLineRange(
        [{ start: { line: 0, character: 2 }, end: { line: 0, character: 9 } }],
        10,
      ),
    ).toEqual({ startLine: 1, endLine: 1 });
    expect(
      resolveEditorSelectedLineRange(
        [{ start: { line: 1, character: 0 }, end: { line: 4, character: 0 } }],
        10,
      ),
    ).toEqual({ startLine: 2, endLine: 4 });
    expect(
      resolveEditorSelectedLineRange(
        [{ start: { line: 5, character: 3 }, end: { line: 2, character: 1 } }],
        10,
      ),
    ).toEqual({ startLine: 3, endLine: 6 });
    expect(
      resolveEditorSelectedLineRange(
        [
          { start: { line: 1, character: 0 }, end: { line: 2, character: 5 } },
          { start: { line: 6, character: 1 }, end: { line: 7, character: 0 } },
        ],
        10,
      ),
    ).toEqual({ startLine: 2, endLine: 7 });
  });
});

describe("unlockOpenDocument", () => {
  const fixture = NodeFS.readFileSync(
    new URL("../../../test/fixtures/file-passwords/locked.odt", import.meta.url),
  );

  it("unlocks the fixture identically with and without crypto.subtle, and rejects wrong passwords", async () => {
    const load = () => JSZip.loadAsync(fixture);
    const native = await load();
    await unlockOpenDocument(native, "open me");
    const expected = await native.file("content.xml")?.async("uint8array");
    expect(expected?.byteLength).toBeGreaterThan(0);

    vi.stubGlobal("crypto", undefined);
    try {
      const fallback = await load();
      await unlockOpenDocument(fallback, "open me");
      expect(await fallback.file("content.xml")?.async("uint8array")).toEqual(expected);
    } finally {
      vi.unstubAllGlobals();
    }

    await expect(unlockOpenDocument(await load(), "wrong")).rejects.toMatchObject({
      code: "password-incorrect",
    });
  });
});
