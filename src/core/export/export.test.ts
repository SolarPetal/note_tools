import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DOMParser } from "@xmldom/xmldom";
import { afterEach, describe, expect, it } from "vitest";
import { applyHighlight, allTextNodes, resolveOffset } from "../annotate/highlight.js";
import { attachNote } from "../annotate/note.js";
import { checkOcfHeader, unpackEpub } from "../epub/ocf.js";
import { parseXhtml, serializeXhtml } from "../epub/integrity.js";
import { OPF_NS, parseOpf, resolveHref, type OpfDoc } from "../epub/opf.js";
import { decodeEpubPathRef, resolvePackageHref } from "../epub/paths.js";
import {
  EPUB2_GROUP_CLASS_PREFIX,
  EPUB_OPS_NS,
  XHTML_NS,
  groupIdFromEpub2Classes,
  hlColorClass,
  HL_COLORS,
  type HlColor,
} from "../epub/marks.js";
import { flattenToc, hrefPath, parseNav, parseNcx, type TocEntry } from "../epub/toc.js";
import {
  createEpubFixture,
  type EpubFixture,
  type EpubFixtureChapter,
  type EpubFixtureVersion,
} from "../../test/fixtures/epub.js";
import { exportAnnotatedEpub } from "./export.js";
import { HIGHLIGHTS_HREF, HIGHLIGHTS_LABEL, NOTES_CSS_HREF } from "./package.js";

const tempDirs: string[] = [];
const NCX_NS = "http://www.daisy.org/z3986/2005/ncx/";
const FOREIGN_NS = "urn:note-tools:test-foreign";

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

interface PreparedBook {
  fixture: EpubFixture;
  workspace: string;
  bookDir: string;
}

interface InspectedExport {
  root: string;
  opf: OpfDoc;
  opfPath: string;
  highlightsPath: string;
  cssPath: string;
  tocPath: string;
  tocEntries: TocEntry[];
  highlightManifestIds: Set<string>;
}

async function tempDir(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "note-tools-export-test-"));
  tempDirs.push(directory);
  return directory;
}

function packageFile(root: string, packagePath: string): string {
  return path.join(root, ...packagePath.split("/"));
}

async function prepareBook(version: EpubFixtureVersion): Promise<PreparedBook> {
  const fixture = await createEpubFixture(await tempDir(), { version });
  const workspace = await tempDir();
  await unpackEpub(fixture.epubPath, workspace);
  const bookDir = await tempDir();
  await fs.copyFile(fixture.epubPath, path.join(bookDir, "original.epub"));
  return { fixture, workspace, bookDir };
}

async function markChapter(
  workspace: string,
  chapter: EpubFixtureChapter,
  needle: string,
  groupId: string,
  note?: string,
  color?: HlColor,
): Promise<string> {
  const file = packageFile(workspace, chapter.path);
  const doc = parseXhtml(await fs.readFile(file, "utf8"));
  const body = doc.getElementsByTagName("body")[0] as unknown as Element;
  const text = allTextNodes(body).map((node) => node.data).join("");
  const start = text.indexOf(needle);
  if (start < 0) throw new Error(`fixture 章节中找不到待标注文字：${needle}`);
  const result = applyHighlight(
    resolveOffset(body, start),
    resolveOffset(body, start + needle.length),
    { groupId, ...(color ? { extraClass: hlColorClass(color) } : {}) },
  );
  if (note !== undefined) attachNote(body, groupId, note);
  await fs.writeFile(file, serializeXhtml(doc), "utf8");
  return result.anchorId;
}

async function exportBook(book: PreparedBook, fileName: string): Promise<string> {
  const destination = path.join(await tempDir(), fileName);
  await exportAnnotatedEpub({
    workspaceRoot: book.workspace,
    opfPath: book.fixture.opfPath,
    bookDir: book.bookDir,
    destination,
  });
  return destination;
}

async function inspectExport(epubPath: string): Promise<InspectedExport> {
  const root = await tempDir();
  const unpacked = await unpackEpub(epubPath, root);
  const opf = parseOpf(await fs.readFile(packageFile(root, unpacked.opfPath), "utf8"));
  const highlightsPath = resolveHref(unpacked.opfPath, HIGHLIGHTS_HREF);
  const cssPath = resolveHref(unpacked.opfPath, NOTES_CSS_HREF);
  const highlightItems = opf.manifest.filter(
    (item) => !item.remote && resolveHref(unpacked.opfPath, item.href) === highlightsPath,
  );
  const cssItems = opf.manifest.filter(
    (item) => !item.remote && resolveHref(unpacked.opfPath, item.href) === cssPath,
  );
  expect(highlightItems).toHaveLength(1);
  expect(cssItems).toHaveLength(1);

  const highlightManifestIds = new Set(highlightItems.map((item) => item.id));
  expect(opf.spine.filter((id) => highlightManifestIds.has(id))).toHaveLength(1);

  const tocItem = opf.version.startsWith("2")
    ? opf.manifest.find((item) => item.id === opf.ncxId)
    : opf.manifest.find((item) => item.id === opf.navId);
  if (!tocItem) throw new Error("导出产物缺少 TOC manifest item");
  const tocPath = resolveHref(unpacked.opfPath, tocItem.href);
  const tocXml = await fs.readFile(packageFile(root, tocPath), "utf8");
  const tocEntries = flattenToc(opf.version.startsWith("2") ? parseNcx(tocXml) : parseNav(tocXml));
  const highlightsEntries = tocEntries.filter((entry) =>
    xmlHrefTargets(tocPath, entry.href, highlightsPath),
  );
  expect(highlightsEntries).toHaveLength(1);
  expect(highlightsEntries[0]!.label).toBe(HIGHLIGHTS_LABEL);
  expect(resolveXmlHref(tocPath, hrefPath(highlightsEntries[0]!.href))).toBe(highlightsPath);

  return {
    root,
    opf,
    opfPath: unpacked.opfPath,
    highlightsPath,
    cssPath,
    tocPath,
    tocEntries,
    highlightManifestIds,
  };
}

describe("exportAnnotatedEpub", () => {
  it("★ 历史泄漏的阅读器样式绝不进导出物——零标注章节也要清", async () => {
    // 真实事故：旧版 injectStyle 没盖所有权标记，整段阅读器 CSS 被保存进了工作副本。
    // 其中 `.nt-note { display: none }` 会让用户批注在导出的书里隐形，而导出用的
    // nt-notes.css 从没给 .nt-note 设过 display，层叠里没有竞争者。
    const book = await prepareBook("3.0");
    const LEAKED = [
      "<style id=\"nt-reader-style\" type=\"text/css\">",
      ".nt-hl { background: #ffe58f; }",
      ".nt-ref { text-decoration: none; }",
      ".nt-note { display: none; }",
      "body { max-width: 42em; }",
      "</style>",
    ].join("\n");

    // 第 0 章有标注，第 2 章零标注——两条分支都要覆盖
    const anchor = await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g1", "批注正文");
    for (const chapter of [book.fixture.chapters[0]!, book.fixture.chapters[2]!]) {
      const file = packageFile(book.workspace, chapter.path);
      const xhtml = await fs.readFile(file, "utf8");
      await fs.writeFile(file, xhtml.replace("</head>", `${LEAKED}\n</head>`), "utf8");
    }

    const destination = path.join(await tempDir(), "annotated-clean.epub");
    const result = await exportAnnotatedEpub({
      workspaceRoot: book.workspace,
      opfPath: book.fixture.opfPath,
      bookDir: book.bookDir,
      destination,
    });
    expect(result.annotationCount).toBe(1);

    const inspected = await inspectExport(destination);
    for (const chapter of [book.fixture.chapters[0]!, book.fixture.chapters[2]!]) {
      const out = await fs.readFile(packageFile(inspected.root, chapter.path), "utf8");
      expect(out, `${chapter.path} 仍带泄漏样式`).not.toContain("nt-reader-style");
      expect(out).not.toContain("max-width: 42em");
      expect(out).not.toContain("display: none");
    }
    // 标注本身完好
    await expectIndexTargets(inspected, [
      { chapterPath: book.fixture.chapters[0]!.path, anchorId: anchor },
    ]);
  });

  it("EPUB 3 导出可解包，索引链接命中 anchor，且原 workspace 完全不变", async () => {
    const book = await prepareBook("3.0");
    const firstAnchor = await markChapter(
      book.workspace,
      book.fixture.chapters[0]!,
      "你好，世界",
      "g1",
      "这句要记住",
    );
    const secondAnchor = await markChapter(
      book.workspace,
      book.fixture.chapters[1]!,
      "const greeting",
      "g2",
    );
    const beforeDigest = await digestDirectory(book.workspace);
    const destination = path.join(await tempDir(), "annotated-3.epub");

    const result = await exportAnnotatedEpub({
      workspaceRoot: book.workspace,
      opfPath: book.fixture.opfPath,
      bookDir: book.bookDir,
      destination,
    });

    expect(result).toEqual({ annotationCount: 2, warnings: [] });
    expect(await digestDirectory(book.workspace)).toBe(beforeDigest);
    const ocf = checkOcfHeader(await fs.readFile(destination));
    expect(ocf.ok, ocf.problems.join("\n")).toBe(true);

    const inspected = await inspectExport(destination);
    expect(await fs.readFile(packageFile(inspected.root, inspected.cssPath), "utf8")).toContain(
      ".nt-hl",
    );
    expect(await stylesheetCount(inspected, book.fixture.chapters[0]!)).toBe(1);
    expect(await stylesheetCount(inspected, book.fixture.chapters[1]!)).toBe(1);
    expect(await stylesheetCount(inspected, book.fixture.chapters[2]!)).toBe(0);
    await expectIndexTargets(inspected, [
      { chapterPath: book.fixture.chapters[0]!.path, anchorId: firstAnchor },
      { chapterPath: book.fixture.chapters[1]!.path, anchorId: secondAnchor },
    ]);
    const index = parseXhtml(
      await fs.readFile(packageFile(inspected.root, inspected.highlightsPath), "utf8"),
    );
    const indexChapters = elementsWithClass(index, "nt-index-chapter");
    expect(indexChapters).toHaveLength(2);
    expect(indexChapters.every((element) => localNameOf(element) === "section")).toBe(true);
    expect(elements(index, "h2").map((heading) => heading.textContent?.trim())).toEqual([
      book.fixture.chapters[0]!.title,
      book.fixture.chapters[1]!.title,
    ]);

    const chapter = parseXhtml(
      await fs.readFile(packageFile(inspected.root, book.fixture.chapters[0]!.path), "utf8"),
    );
    const note = elementsWithClass(chapter, "nt-note")[0]!;
    const ref = elementsWithClass(chapter, "nt-ref")[0]!;
    expect(localNameOf(note)).toBe("aside");
    expect(epubTypeOf(note)).toBe("footnote");
    expect(epubTypeOf(ref)).toBe("noteref");
  });

  it.each<EpubFixtureVersion>(["2.0", "3.0"])(
    "★ EPUB %s 导出物必须带上颜色——否则用户在别的阅读器里看到的还是一色",
    async (version) => {
      const book = await prepareBook(version);
      await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g-sky", undefined, "sky");

      const destination = await exportBook(book, `color-${version}.epub`);
      const inspected = await inspectExport(destination);

      // ① 样式表里四色齐全。少一条，那种颜色在导出的书里就退回默认色
      const css = await fs.readFile(packageFile(inspected.root, inspected.cssPath), "utf8");
      for (const color of HL_COLORS) {
        expect(css).toContain(`.nt-hl.${hlColorClass(color)}`);
      }

      // ② 正文里的颜色 class 熬过了导出变换（EPUB 2 还要经历 data-hl → class token 的降级）
      const chapter = parseXhtml(
        await fs.readFile(packageFile(inspected.root, book.fixture.chapters[0]!.path), "utf8"),
      );
      const highlights = elementsWithClass(chapter, "nt-hl");
      expect(highlights.length).toBeGreaterThan(0);
      for (const span of highlights) {
        expect((span.getAttribute("class") ?? "").split(/\s+/)).toContain(hlColorClass("sky"));
      }

      // ③ 「我的重点」索引页本身也能看出分级
      const index = parseXhtml(
        await fs.readFile(packageFile(inspected.root, inspected.highlightsPath), "utf8"),
      );
      const quoted = elementsWithClass(index, "nt-hl");
      expect(quoted.length).toBeGreaterThan(0);
      expect((quoted[0]!.getAttribute("class") ?? "").split(/\s+/)).toContain(hlColorClass("sky"));
    },
  );

  it("没上色的高亮不会在导出物里被塞进颜色 class", async () => {
    const book = await prepareBook("3.0");
    await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g-plain");

    const inspected = await inspectExport(await exportBook(book, "color-none.epub"));
    const chapter = parseXhtml(
      await fs.readFile(packageFile(inspected.root, book.fixture.chapters[0]!.path), "utf8"),
    );
    for (const span of elementsWithClass(chapter, "nt-hl")) {
      for (const color of HL_COLORS) {
        expect((span.getAttribute("class") ?? "").split(/\s+/)).not.toContain(hlColorClass(color));
      }
    }
  });

  it("EPUB 2 将 popup note 降级为普通 div，并重排唯一 NCX playOrder", async () => {
    const book = await prepareBook("2.0");
    const anchorId = await markChapter(
      book.workspace,
      book.fixture.chapters[0]!,
      "你好，世界",
      "legacy",
      "EPUB 2 普通锚点批注",
    );
    const destination = await exportBook(book, "annotated-2.epub");
    const inspected = await inspectExport(destination);

    const chapter = parseXhtml(
      await fs.readFile(packageFile(inspected.root, book.fixture.chapters[0]!.path), "utf8"),
    );
    const highlights = elementsWithClass(chapter, "nt-hl");
    expect(highlights.length).toBeGreaterThan(0);
    expect(highlights.every((element) => !element.hasAttribute("data-hl"))).toBe(true);
    expect(highlights.every((element) => {
      const classes = classNamesOf(element);
      const token = classes.find((name) => name.startsWith(EPUB2_GROUP_CLASS_PREFIX));
      return token !== undefined &&
        /^[A-Za-z0-9._:-]+$/.test(token) &&
        groupIdFromEpub2Classes(classes) === "legacy";
    })).toBe(true);
    const note = elementsWithClass(chapter, "nt-note")[0]!;
    const ref = elementsWithClass(chapter, "nt-ref")[0]!;
    expect(localNameOf(note)).toBe("div");
    expect(epubTypeOf(note)).toBe("");
    expect(epubTypeOf(ref)).toBe("");
    await expectIndexTargets(inspected, [
      { chapterPath: book.fixture.chapters[0]!.path, anchorId },
    ]);

    const index = parseXhtml(
      await fs.readFile(packageFile(inspected.root, inspected.highlightsPath), "utf8"),
    );
    const indexChapters = elementsWithClass(index, "nt-index-chapter");
    expect(indexChapters).toHaveLength(1);
    expect(indexChapters.every((element) => localNameOf(element) === "div")).toBe(true);
    expect(elements(index, "section")).toHaveLength(0);

    const ncx = parseXml(await fs.readFile(packageFile(inspected.root, inspected.tocPath), "utf8"));
    const playOrders = elements(ncx, "navPoint").map((point) => point.getAttribute("playOrder"));
    expect(playOrders).toEqual(playOrders.map((_, index) => String(index + 1)));
    expect(new Set(playOrders).size).toBe(playOrders.length);
  });

  it.each<EpubFixtureVersion>(["2.0", "3.0"])(
    "EPUB %s 对导出产物再导出仍不重复 manifest/spine/TOC/CSS",
    async (version) => {
      const firstBook = await prepareBook(version);
      await markChapter(
        firstBook.workspace,
        firstBook.fixture.chapters[0]!,
        "你好，世界",
        "stable",
        "重复导出仍只有一份",
      );
      const firstEpub = await exportBook(firstBook, `first-${version}.epub`);

      const secondWorkspace = await tempDir();
      const unpacked = await unpackEpub(firstEpub, secondWorkspace);
      const secondBookDir = await tempDir();
      await fs.copyFile(firstEpub, path.join(secondBookDir, "original.epub"));
      const secondDestination = path.join(await tempDir(), `second-${version}.epub`);
      const secondResult = await exportAnnotatedEpub({
        workspaceRoot: secondWorkspace,
        opfPath: unpacked.opfPath,
        bookDir: secondBookDir,
        destination: secondDestination,
      });

      expect(secondResult.annotationCount).toBe(1);
      const inspected = await inspectExport(secondDestination);
      expect(await stylesheetCount(inspected, firstBook.fixture.chapters[0]!)).toBe(1);
      if (version === "2.0") {
        const chapter = parseXhtml(
          await fs.readFile(
            packageFile(inspected.root, firstBook.fixture.chapters[0]!.path),
            "utf8",
          ),
        );
        const highlights = elementsWithClass(chapter, "nt-hl");
        expect(highlights.length).toBeGreaterThan(0);
        expect(highlights.every((element) => !element.hasAttribute("data-hl"))).toBe(true);
        expect(highlights.every((element) =>
          groupIdFromEpub2Classes(classNamesOf(element)) === "stable"
        )).toBe(true);
      }
      const index = parseXhtml(
        await fs.readFile(packageFile(inspected.root, inspected.highlightsPath), "utf8"),
      );
      expect(elements(index, "a").filter((anchor) => anchor.getAttribute("href")?.includes("#"))).toHaveLength(1);
      expect(inspected.tocEntries.filter((entry) => entry.label === HIGHLIGHTS_LABEL)).toHaveLength(1);
      expect(inspected.opf.spine.filter((id) => inspected.highlightManifestIds.has(id))).toHaveLength(1);
    },
  );

  it("EPUB 2 只降级本章重建出的 group，不改写原书同名 class", async () => {
    const book = await prepareBook("2.0");
    await markChapter(
      book.workspace,
      book.fixture.chapters[0]!,
      "你好，世界",
      "owned",
      "只处理这条批注",
    );
    const chapterFile = packageFile(book.workspace, book.fixture.chapters[0]!.path);
    const chapterXml = await fs.readFile(chapterFile, "utf8");
    const decoys = `
    <span class="nt-hl author-highlight" data-hl="author-group" data-decoy="highlight"></span>
    <a xmlns:epub="${EPUB_OPS_NS}" class="nt-ref author-ref"
      href="#author-note" epub:type="noteref" data-decoy="ref">原书引用</a>
    <aside xmlns:epub="${EPUB_OPS_NS}" class="nt-note author-note"
      id="author-note" epub:type="footnote" data-decoy="note">
      <p>原书脚注</p>
    </aside>`;
    await fs.writeFile(chapterFile, chapterXml.replace("</body>", `${decoys}\n  </body>`), "utf8");

    const inspected = await inspectExport(await exportBook(book, "owned-groups.epub"));
    const chapter = parseXhtml(
      await fs.readFile(packageFile(inspected.root, book.fixture.chapters[0]!.path), "utf8"),
    );

    const decoyHighlight = elements(chapter).find(
      (element) => element.getAttribute("data-decoy") === "highlight",
    )!;
    const decoyRef = elements(chapter).find(
      (element) => element.getAttribute("data-decoy") === "ref",
    )!;
    const decoyNote = elements(chapter).find(
      (element) => element.getAttribute("data-decoy") === "note",
    )!;
    expect(decoyHighlight.getAttribute("data-hl")).toBe("author-group");
    expect(classNamesOf(decoyHighlight)).toContain("author-highlight");
    expect(decoyRef.getAttribute("href")).toBe("#author-note");
    expect(epubTypeOf(decoyRef)).toBe("noteref");
    expect(localNameOf(decoyNote)).toBe("aside");
    expect(epubTypeOf(decoyNote)).toBe("footnote");

    const ownedHighlights = elementsWithClass(chapter, "nt-hl").filter(
      (element) => element.getAttribute("data-decoy") === null,
    );
    expect(ownedHighlights.length).toBeGreaterThan(0);
    expect(ownedHighlights.every((element) => !element.hasAttribute("data-hl"))).toBe(true);
    expect(elementsWithClass(chapter, "nt-note").some(
      (element) => element.getAttribute("id") === "note-owned" && localNameOf(element) === "div",
    )).toBe(true);
  });

  it.each<EpubFixtureVersion>(["2.0", "3.0"])(
    "EPUB %s TOC 忽略 foreign namespace 的同名 decoy",
    async (version) => {
      const book = await prepareBook(version);
      await markChapter(
        book.workspace,
        book.fixture.chapters[0]!,
        "你好，世界",
        `toc-${version}`,
      );
      const tocFile = packageFile(book.workspace, book.fixture.tocPath);
      const tocXml = await fs.readFile(tocFile, "utf8");
      const withDecoy = version === "2.0"
        ? tocXml.replace(
          "  <navMap>",
          `  <ext:navMap xmlns:ext="${FOREIGN_NS}">
    <ext:navPoint id="foreign-point" playOrder="900">
      <ext:navLabel><ext:text>Foreign NCX</ext:text></ext:navLabel>
      <ext:content src="foreign.xhtml"/>
    </ext:navPoint>
  </ext:navMap>
  <navMap>`,
        )
        : tocXml.replace(
          "  <body>",
          `  <body>
    <ext:nav xmlns:ext="${FOREIGN_NS}" epub:type="toc">
      <ext:ol><ext:li><ext:a href="foreign.xhtml">Foreign nav</ext:a></ext:li></ext:ol>
    </ext:nav>`,
        );
      await fs.writeFile(tocFile, withDecoy, "utf8");

      const inspected = await inspectExport(await exportBook(book, `foreign-toc-${version}.epub`));
      const exportedToc = parseXml(
        await fs.readFile(packageFile(inspected.root, inspected.tocPath), "utf8"),
      );
      const foreignElements = elements(exportedToc).filter(
        (element) => element.namespaceURI === FOREIGN_NS,
      );
      expect(foreignElements.length).toBeGreaterThan(0);
      expect(foreignElements.some(
        (element) => (element.textContent ?? "").includes(HIGHLIGHTS_LABEL),
      )).toBe(false);
      expect(foreignElements.some(
        (element) => (element.getAttribute("href") ?? element.getAttribute("src") ?? "")
          .includes("note-tools"),
      )).toBe(false);
    },
  );

  it("EPUB 3 TOC 忽略绑定到 foreign namespace 的 epub:type", async () => {
    const book = await prepareBook("3.0");
    await markChapter(
      book.workspace,
      book.fixture.chapters[0]!,
      "你好，世界",
      "foreign-attribute-toc",
    );
    const tocFile = packageFile(book.workspace, book.fixture.tocPath);
    const tocXml = await fs.readFile(tocFile, "utf8");
    await fs.writeFile(
      tocFile,
      tocXml.replace(
        "  <body>",
        `  <body>
    <nav id="foreign-attribute-nav" xmlns:epub="${FOREIGN_NS}" epub:type="toc">
      <ol><li><a href="foreign.xhtml">Foreign attribute nav</a></li></ol>
    </nav>`,
      ),
      "utf8",
    );

    const inspected = await inspectExport(
      await exportBook(book, "foreign-attribute-toc.epub"),
    );
    const exportedToc = parseXml(
      await fs.readFile(packageFile(inspected.root, inspected.tocPath), "utf8"),
    );
    const decoy = elements(exportedToc).find(
      (element) => element.getAttribute("id") === "foreign-attribute-nav",
    );
    expect(decoy).toBeDefined();
    expect(decoy?.textContent).not.toContain(HIGHLIGHTS_LABEL);
  });

  it.each<EpubFixtureVersion>(["2.0", "3.0"])(
    "EPUB %s namespace-less TOC 仍可导出",
    async (version) => {
      const book = await prepareBook(version);
      await markChapter(
        book.workspace,
        book.fixture.chapters[0]!,
        "你好，世界",
        `namespace-less-toc-${version}`,
      );
      const tocFile = packageFile(book.workspace, book.fixture.tocPath);
      const tocXml = await fs.readFile(tocFile, "utf8");
      await fs.writeFile(
        tocFile,
        tocXml.replace(
          version === "2.0" ? ` xmlns="${NCX_NS}"` : ` xmlns="${XHTML_NS}"`,
          "",
        ),
        "utf8",
      );

      const inspected = await inspectExport(
        await exportBook(book, `namespace-less-toc-${version}.epub`),
      );
      const exportedToc = parseXml(
        await fs.readFile(packageFile(inspected.root, inspected.tocPath), "utf8"),
      );
      expect(exportedToc.documentElement.namespaceURI ?? null).toBe(null);
      const inserted = version === "2.0"
        ? elements(exportedToc, "text").find(
          (element) => element.textContent?.trim() === HIGHLIGHTS_LABEL,
        )
        : elements(exportedToc, "a").find(
          (element) => element.textContent?.trim() === HIGHLIGHTS_LABEL,
        );
      expect(inserted).toBeDefined();
      expect(inserted?.namespaceURI ?? null).toBe(null);
    },
  );

  it("OPF 同名扩展元素不会冒充规范 manifest/spine", async () => {
    const book = await prepareBook("3.0");
    await markChapter(
      book.workspace,
      book.fixture.chapters[0]!,
      "你好，世界",
      "namespace-safe",
    );
    const opfFile = packageFile(book.workspace, book.fixture.opfPath);
    const opfXml = await fs.readFile(opfFile, "utf8");
    await fs.writeFile(
      opfFile,
      opfXml.replace(
        "  <manifest>",
        `  <ext:manifest xmlns:ext="urn:note-tools:test-extension">
    <ext:item id="decoy" href="decoy.xhtml" media-type="application/xhtml+xml"/>
  </ext:manifest>
  <ext:spine xmlns:ext="urn:note-tools:test-extension"><ext:itemref idref="decoy"/></ext:spine>
  <manifest>`,
      ),
      "utf8",
    );

    const inspected = await inspectExport(await exportBook(book, "namespace-safe.epub"));
    const exportedOpf = parseXml(
      await fs.readFile(packageFile(inspected.root, inspected.opfPath), "utf8"),
    );
    const extensionElements = elements(exportedOpf).filter(
      (element) => element.namespaceURI === "urn:note-tools:test-extension",
    );
    expect(extensionElements.filter((element) => localNameOf(element) === "manifest")).toHaveLength(1);
    expect(extensionElements.filter((element) => localNameOf(element) === "spine")).toHaveLength(1);
    expect(extensionElements.filter((element) => element.getAttribute("id") === "decoy")).toHaveLength(1);
    expect(extensionElements.some((element) =>
      (element.getAttribute("href") ?? "").includes("note-tools"),
    )).toBe(false);
  });

  it("namespace-less OPF 仍可导出，且 foreign decoy 不会截走写入", async () => {
    const book = await prepareBook("3.0");
    await markChapter(
      book.workspace,
      book.fixture.chapters[0]!,
      "你好，世界",
      "namespace-less-opf",
    );
    const opfFile = packageFile(book.workspace, book.fixture.opfPath);
    const opfXml = (await fs.readFile(opfFile, "utf8"))
      .replace(` xmlns="${OPF_NS}"`, "")
      .replace(
        "  <manifest>",
        `  <ext:manifest xmlns:ext="${FOREIGN_NS}">
    <ext:item id="foreign-item" href="foreign.xhtml" media-type="application/xhtml+xml"/>
  </ext:manifest>
  <manifest>`,
      );
    await fs.writeFile(opfFile, opfXml, "utf8");

    const inspected = await inspectExport(await exportBook(book, "namespace-less-opf.epub"));
    const exportedOpf = parseXml(
      await fs.readFile(packageFile(inspected.root, inspected.opfPath), "utf8"),
    );
    expect(exportedOpf.documentElement.namespaceURI ?? null).toBe(null);
    const foreignElements = elements(exportedOpf).filter(
      (element) => element.namespaceURI === FOREIGN_NS,
    );
    expect(foreignElements.some(
      (element) => (element.getAttribute("href") ?? "").includes("note-tools"),
    )).toBe(false);
    const highlightsItem = elements(exportedOpf, "item").find((element) => {
      const href = element.getAttribute("href") ?? "";
      return element.namespaceURI === null && href.includes("note-tools/highlights.xhtml");
    });
    expect(highlightsItem).toBeDefined();
  });

  it.each(["before", "after"] as const)(
    "highlights manifest ID 与正文重复时保留正文与标注（旧项在正文 %s）",
    async (position) => {
      const book = await prepareBook("3.0");
      const chapter = book.fixture.chapters[0]!;
      const anchorId = await markChapter(
        book.workspace,
        chapter,
        "你好，世界",
        `duplicate-manifest-id-${position}`,
        "重复 ID 不能吞掉这条批注",
      );
      const opfFile = packageFile(book.workspace, book.fixture.opfPath);
      const opfXml = await fs.readFile(opfFile, "utf8");
      const chapterItem =
        `<item id="${chapter.id}" href="${chapter.href}" media-type="application/xhtml+xml"/>`;
      const staleHighlights =
        `<item id="${chapter.id}" href="${HIGHLIGHTS_HREF}" media-type="application/xhtml+xml"/>`;
      expect(opfXml).toContain(chapterItem);
      const replacement = position === "before"
        ? `${staleHighlights}\n    ${chapterItem}`
        : `${chapterItem}\n    ${staleHighlights}`;
      await fs.writeFile(opfFile, opfXml.replace(chapterItem, replacement), "utf8");
      const beforeDigest = await digestDirectory(book.workspace);
      const destination = path.join(await tempDir(), `duplicate-manifest-id-${position}.epub`);

      const result = await exportAnnotatedEpub({
        workspaceRoot: book.workspace,
        opfPath: book.fixture.opfPath,
        bookDir: book.bookDir,
        destination,
      });

      expect(result).toEqual({ annotationCount: 1, warnings: [] });
      expect(await digestDirectory(book.workspace)).toBe(beforeDigest);
      const inspected = await inspectExport(destination);
      const bodyItem = inspected.opf.manifest.find((item) => item.id === chapter.id);
      expect(bodyItem && resolveHref(inspected.opfPath, bodyItem.href)).toBe(chapter.path);
      expect(inspected.opf.spine.filter((idref) => idref === chapter.id)).toHaveLength(1);
      expect([...inspected.highlightManifestIds]).not.toContain(chapter.id);
      expect(await stylesheetCount(inspected, chapter)).toBe(1);
      await expectIndexTargets(inspected, [{ chapterPath: chapter.path, anchorId }]);
    },
  );

  it.each<EpubFixtureVersion>(["2.0", "3.0"])(
    "EPUB %s 零标注导出与重复导出保持空索引且不注入章节 CSS",
    async (version) => {
      const book = await prepareBook(version);
      const firstDestination = path.join(await tempDir(), `empty-first-${version}.epub`);
      const firstResult = await exportAnnotatedEpub({
        workspaceRoot: book.workspace,
        opfPath: book.fixture.opfPath,
        bookDir: book.bookDir,
        destination: firstDestination,
      });
      expect(firstResult).toEqual({ annotationCount: 0, warnings: [] });

      const firstInspected = await inspectExport(firstDestination);
      for (const chapter of book.fixture.chapters) {
        expect(await stylesheetCount(firstInspected, chapter)).toBe(0);
      }
      const firstIndex = parseXhtml(
        await fs.readFile(
          packageFile(firstInspected.root, firstInspected.highlightsPath),
          "utf8",
        ),
      );
      expect(elementsWithClass(firstIndex, "nt-index-empty")).toHaveLength(1);
      expect(elementsWithClass(firstIndex, "nt-index-chapter")).toHaveLength(0);
      expect(elements(firstIndex, "a").filter(
        (anchor) => anchor.getAttribute("href")?.includes("#"),
      )).toHaveLength(0);

      const secondWorkspace = await tempDir();
      const unpacked = await unpackEpub(firstDestination, secondWorkspace);
      const secondBookDir = await tempDir();
      await fs.copyFile(firstDestination, path.join(secondBookDir, "original.epub"));
      const secondDestination = path.join(await tempDir(), `empty-second-${version}.epub`);
      const secondResult = await exportAnnotatedEpub({
        workspaceRoot: secondWorkspace,
        opfPath: unpacked.opfPath,
        bookDir: secondBookDir,
        destination: secondDestination,
      });
      expect(secondResult).toEqual({ annotationCount: 0, warnings: [] });

      const secondInspected = await inspectExport(secondDestination);
      for (const chapter of book.fixture.chapters) {
        expect(await stylesheetCount(secondInspected, chapter)).toBe(0);
      }
      const secondIndex = parseXhtml(
        await fs.readFile(
          packageFile(secondInspected.root, secondInspected.highlightsPath),
          "utf8",
        ),
      );
      expect(elementsWithClass(secondIndex, "nt-index-empty")).toHaveLength(1);
      expect(secondInspected.tocEntries.filter(
        (entry) => entry.label === HIGHLIGHTS_LABEL,
      )).toHaveLength(1);
      expect(secondInspected.opf.spine.filter(
        (idref) => secondInspected.highlightManifestIds.has(idref),
      )).toHaveLength(1);
    },
  );

  it('EPUB 3 缺少 epub:type="toc" 时拒绝导出，不会误写 landmarks', async () => {
    const book = await prepareBook("3.0");
    const navFile = packageFile(book.workspace, book.fixture.tocPath);
    const nav = await fs.readFile(navFile, "utf8");
    await fs.writeFile(navFile, nav.replace('epub:type="toc"', 'epub:type="landmarks"'), "utf8");
    const beforeDigest = await digestDirectory(book.workspace);
    const destination = path.join(await tempDir(), "missing-toc.epub");

    await expect(
      exportAnnotatedEpub({
        workspaceRoot: book.workspace,
        opfPath: book.fixture.opfPath,
        bookDir: book.bookDir,
        destination,
      }),
    ).rejects.toThrow(/epub:type="toc"/);
    expect(await digestDirectory(book.workspace)).toBe(beforeDigest);
    await expect(fs.access(destination)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("拒绝覆盖 original.epub 或把 destination 放进 workspace，且大小写绕不过去", async () => {
    const book = await prepareBook("3.0");
    const original = path.join(book.bookDir, "original.epub");
    const originalDigest = sha256(await fs.readFile(original));

    await expect(
      exportAnnotatedEpub({
        workspaceRoot: book.workspace,
        opfPath: book.fixture.opfPath,
        bookDir: book.bookDir,
        destination: original.toUpperCase(),
      }),
    ).rejects.toThrow(/original\.epub/);
    await expect(
      exportAnnotatedEpub({
        workspaceRoot: book.workspace,
        opfPath: book.fixture.opfPath,
        bookDir: book.bookDir,
        destination: path.join(book.workspace.toUpperCase(), "nested", "bad.epub"),
      }),
    ).rejects.toThrow(/workspace/);
    expect(sha256(await fs.readFile(original))).toBe(originalDigest);
  });

  it("destination 经 symlink/junction alias 也不能落入 workspace 或覆盖 original.epub", async () => {
    const book = await prepareBook("3.0");
    const aliases = await tempDir();
    const workspaceAlias = path.join(aliases, "workspace-alias");
    const bookAlias = path.join(aliases, "book-alias");
    await createDirectoryAlias(book.workspace, workspaceAlias);
    await createDirectoryAlias(book.bookDir, bookAlias);
    const original = path.join(book.bookDir, "original.epub");
    const originalDigest = sha256(await fs.readFile(original));

    await expect(
      exportAnnotatedEpub({
        workspaceRoot: book.workspace,
        opfPath: book.fixture.opfPath,
        bookDir: book.bookDir,
        destination: path.join(workspaceAlias, "nested", "bad.epub"),
      }),
    ).rejects.toThrow(/workspace/);
    await expect(
      exportAnnotatedEpub({
        workspaceRoot: book.workspace,
        opfPath: book.fixture.opfPath,
        bookDir: book.bookDir,
        destination: path.join(bookAlias, "original.epub"),
      }),
    ).rejects.toThrow(/original\.epub/);
    expect(sha256(await fs.readFile(original))).toBe(originalDigest);
    await expect(fs.access(path.join(book.workspace, "nested", "bad.epub")))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("workspace 内含 symlink/junction 时拒绝复制，外部内容与目标均不受影响", async () => {
    const book = await prepareBook("3.0");
    const external = await tempDir();
    const sentinel = path.join(external, "sentinel.txt");
    await fs.writeFile(sentinel, "do-not-touch", "utf8");
    await createDirectoryAlias(external, path.join(book.workspace, "linked-outside"));
    const destination = path.join(await tempDir(), "must-not-exist.epub");

    await expect(
      exportAnnotatedEpub({
        workspaceRoot: book.workspace,
        opfPath: book.fixture.opfPath,
        bookDir: book.bookDir,
        destination,
      }),
    ).rejects.toThrow(/symlink|junction|符号链接|目录联接/);
    expect(await fs.readFile(sentinel, "utf8")).toBe("do-not-touch");
    await expect(fs.access(destination)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

async function stylesheetCount(
  inspected: InspectedExport,
  chapter: EpubFixtureChapter,
): Promise<number> {
  const doc = parseXhtml(
    await fs.readFile(packageFile(inspected.root, chapter.path), "utf8"),
  );
  return elements(doc, "link").filter((link) => {
    const href = link.getAttribute("href") ?? "";
    return href !== "" && resolveXmlHref(chapter.path, href) === inspected.cssPath;
  }).length;
}

async function expectIndexTargets(
  inspected: InspectedExport,
  expected: Array<{ chapterPath: string; anchorId: string }>,
): Promise<void> {
  const doc = parseXhtml(
    await fs.readFile(packageFile(inspected.root, inspected.highlightsPath), "utf8"),
  );
  const links = elements(doc, "a")
    .map((anchor) => anchor.getAttribute("href") ?? "")
    .filter((href) => href.includes("#"));
  expect(links).toHaveLength(expected.length);

  const actual = new Set<string>();
  for (const href of links) {
    expect(href).not.toMatch(/^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/)/);
    const splitAt = href.indexOf("#");
    const targetPath = resolveXmlHref(inspected.highlightsPath, href.slice(0, splitAt));
    const anchorId = decodeURIComponent(href.slice(splitAt + 1));
    actual.add(`${targetPath}#${anchorId}`);

    const target = parseXhtml(await fs.readFile(packageFile(inspected.root, targetPath), "utf8"));
    expect(elements(target).some((element) => element.getAttribute("id") === anchorId)).toBe(true);
  }
  expect(actual).toEqual(new Set(expected.map((item) => `${item.chapterPath}#${item.anchorId}`)));
}

function resolveXmlHref(baseFile: string, rawHref: string): string {
  return resolvePackageHref(
    baseFile,
    decodeEpubPathRef(rawHref, "export test href"),
    "export test href",
  );
}

function xmlHrefTargets(baseFile: string, rawHref: string, targetPath: string): boolean {
  const rawPath = hrefPath(rawHref);
  if (!rawPath) return false;
  try {
    return resolveXmlHref(baseFile, rawPath) === targetPath;
  } catch {
    return false;
  }
}

function elements(doc: Document, localName?: string): Element[] {
  const out: Element[] = [];
  const visit = (node: Node | null): void => {
    if (!node) return;
    if (
      node.nodeType === 1 &&
      (localName === undefined || localNameOf(node as Element) === localName)
    ) {
      out.push(node as Element);
    }
    for (const child of Array.from(node.childNodes ?? [])) visit(child);
  };
  visit(doc.documentElement);
  return out;
}

function elementsWithClass(doc: Document, className: string): Element[] {
  return elements(doc).filter((element) =>
    classNamesOf(element).includes(className),
  );
}

function classNamesOf(element: Element): string[] {
  return (element.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
}

function localNameOf(element: Element): string {
  return element.localName || element.nodeName.replace(/^.*:/, "");
}

function epubTypeOf(element: Element): string {
  return element.getAttributeNS?.(EPUB_OPS_NS, "type")
    ?? (element.namespaceURI ? "" : (element.getAttribute("type") ?? ""));
}

function parseXml(xml: string): Document {
  return new DOMParser().parseFromString(xml, "application/xml") as unknown as Document;
}

async function createDirectoryAlias(target: string, alias: string): Promise<void> {
  await fs.symlink(target, alias, process.platform === "win32" ? "junction" : "dir");
}

async function digestDirectory(root: string): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (directory: string, prefix = ""): Promise<void> => {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute, relative);
      } else if (entry.isFile()) {
        hash.update(relative);
        hash.update("\0");
        hash.update(await fs.readFile(absolute));
        hash.update("\0");
      }
    }
  };
  await walk(root);
  return hash.digest("hex");
}

function sha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}
