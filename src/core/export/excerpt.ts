/**
 * 摘录本：把全书重点单独导出成一本新 EPUB。
 *
 * ## 与「导出带标注的 EPUB」的区别
 *
 * `export.ts` 是往**原书里 upsert**——OPF、spine、TOC 都是改现成的，产物是
 * 一整本书加一页索引。这里是**从零建一本新书**：container、OPF、TOC、内容
 * 文档全部自己生成，产物里没有一个字的原文，只有用户划的重点和写的批注。
 *
 * 由此还省了一件事：**不需要复制 workspace**。只读标注和 TOC，产物是全新
 * 文件，少一次全量拷贝，也少一片可能出错的面。
 *
 * ## 结构：按章分页
 *
 * 原书每一章的重点 = 摘录本里的一章，于是目录能直接跳。做成单页清单也能跑，
 * 但那就只是把现有的 highlights.xhtml 套了个壳，翻起来跟一张长条没区别。
 *
 * ## 为什么跟随原书的 EPUB 版本
 *
 * 摘录本是新书，理论上固定发 EPUB 3 最省事。但用户手上的书是什么版本，说明
 * 他的阅读器生态吃的就是那个版本——给 EPUB 2 用户一本 EPUB 3 摘录本，很可能
 * 根本打不开。两条生成范式的成本都不高，就都支持。
 */

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { packEpub } from "../epub/ocf.js";
import { parseOpf, resolveHref } from "../epub/opf.js";
import { toWorkspacePath, validatePackagePath } from "../epub/paths.js";
import { rebuildFromWorkspace, type Annotation, type TextQuoteSelector } from "../annotate/store.js";
import { HL_PALETTE } from "../annotate/palette.js";
import {
  HL_COLORS,
  MARK,
  hlColorClass,
  isHlColor,
  type HlColor,
} from "../epub/marks.js";
import {
  assertDestinationAllowed,
  assertWorkspaceDirectory,
  chapterLabelsFromToc,
  escapeXml,
  escapeXmlAttribute,
} from "./shared.js";
import { upsertExportPackage, type ExportEpubVersion } from "./package.js";

export interface ExportExcerptOptions {
  workspaceRoot: string;
  opfPath: string;
  bookDir: string;
  destination: string;
  /** 内容指纹，用来派生 deterministic 的 dc:identifier */
  bookId: string;
  title: string;
  creator: string;
  /** 跟随原书 */
  version: ExportEpubVersion;
  /** 注入时钟：EPUB 3 的 dcterms:modified 需要时间戳，测试要它可预测 */
  now?: () => Date;
}

export interface ExportExcerptResult {
  annotationCount: number;
  chapterCount: number;
  warnings: string[];
}

/** 摘录本自己的目录名，不与原书任何路径冲突 */
const PACKAGE_DIR = "OEBPS";
const OPF_NAME = "content.opf";
const CSS_NAME = "excerpt.css";
const NAV_NAME = "nav.xhtml";
const NCX_NAME = "toc.ncx";
const IDENTIFIER_ID = "pub-id";

interface ExcerptChapter {
  /** 摘录本内的文件名，如 ch-001.xhtml */
  fileName: string;
  /** manifest / spine 用的 id */
  id: string;
  label: string;
  annotations: Annotation[];
}

export async function exportExcerptEpub(
  options: ExportExcerptOptions,
): Promise<ExportExcerptResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const destination = path.resolve(options.destination);
  const bookDir = path.resolve(options.bookDir);
  const opfPath = validatePackagePath(options.opfPath, "excerpt OPF path");
  const now = options.now ?? (() => new Date());

  // 与「导出带标注的 EPUB」过同一道闸——共享实现，不各留一份
  await assertWorkspaceDirectory(workspaceRoot);
  await assertDestinationAllowed(workspaceRoot, bookDir, destination);

  const rebuilt = await rebuildFromWorkspace(workspaceRoot, opfPath);
  const chapters = await collectChapters(workspaceRoot, opfPath, rebuilt.annotations);

  // ⚠ 一处重点都没有就拒绝：产出一本空书对用户毫无意义，而且 EPUB 的 spine
  // 不允许为空——那本身就是不合法的 EPUB，不如当场说清楚。
  if (chapters.length === 0) {
    throw new Error("这本书还没有重点，没有可导出的内容");
  }

  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "note-tools-excerpt-"));
  const stageRoot = path.join(temporaryRoot, "excerpt");
  try {
    await writeExcerptTree(stageRoot, chapters, options, now);
    await packEpub(stageRoot, destination, { entryOrder: entryOrderOf(chapters, options.version) });
    return {
      annotationCount: chapters.reduce((sum, c) => sum + c.annotations.length, 0),
      chapterCount: chapters.length,
      warnings: rebuilt.warnings,
    };
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 按 **spine 顺序** 收集有重点的章节。
 *
 * 顺序必须跟着 spine 走而不是标注的插入顺序——摘录本是一本书，章节乱序就废了。
 * （`rebuildFromWorkspace` 恰好也是按 spine 遍历的，但那是它的实现细节，
 * 这里不依赖，自己按 spine 重新排一遍。）
 */
async function collectChapters(
  workspaceRoot: string,
  opfPath: string,
  annotations: readonly Annotation[],
): Promise<ExcerptChapter[]> {
  const opfXml = await fs.readFile(toWorkspacePath(workspaceRoot, opfPath), "utf8");
  const opf = parseOpf(opfXml);

  // 借 upsertExportPackage 定位 TOC（它已经处理了 EPUB 2 的 ncx 与 EPUB 3 的 nav
  // 两种形态）。这里只取它算出的路径与种类，产出的 xml 一概不用。
  const located = upsertExportPackage(opfXml, opfPath);
  const tocXml = await fs.readFile(toWorkspacePath(workspaceRoot, located.tocPath), "utf8");
  const labels = chapterLabelsFromToc(tocXml, located.tocKind, located.tocPath);

  const byChapter = new Map<string, Annotation[]>();
  for (const annotation of annotations) {
    const chapterPath = resolveHref(opfPath, annotation.chapter);
    const list = byChapter.get(chapterPath);
    if (list) list.push(annotation);
    else byChapter.set(chapterPath, [annotation]);
  }

  const manifestById = new Map(opf.manifest.map((item) => [item.id, item]));
  const chapters: ExcerptChapter[] = [];
  for (const idref of opf.spine) {
    const item = manifestById.get(idref);
    if (!item || item.remote || item.mediaType !== "application/xhtml+xml") continue;

    const chapterPath = resolveHref(opfPath, item.href);
    const found = byChapter.get(chapterPath);
    if (!found || found.length === 0) continue;

    const ordinal = String(chapters.length + 1).padStart(3, "0");
    chapters.push({
      fileName: `ch-${ordinal}.xhtml`,
      id: `ch-${ordinal}`,
      label: labels.get(chapterPath) ?? item.href,
      annotations: found,
    });
  }
  return chapters;
}

async function writeExcerptTree(
  stageRoot: string,
  chapters: readonly ExcerptChapter[],
  options: ExportExcerptOptions,
  now: () => Date,
): Promise<void> {
  const pkgDir = path.join(stageRoot, PACKAGE_DIR);
  await fs.mkdir(path.join(stageRoot, "META-INF"), { recursive: true });
  await fs.mkdir(pkgDir, { recursive: true });

  // mimetype 的内容与压缩方式由 packEpub 负责，这里只要它存在即可
  await fs.writeFile(path.join(stageRoot, "mimetype"), "application/epub+zip", "utf8");
  await fs.writeFile(
    path.join(stageRoot, "META-INF", "container.xml"),
    containerXml(`${PACKAGE_DIR}/${OPF_NAME}`),
    "utf8",
  );
  await fs.writeFile(path.join(pkgDir, CSS_NAME), EXCERPT_CSS, "utf8");
  await fs.writeFile(path.join(pkgDir, OPF_NAME), packageDocument(chapters, options, now), "utf8");

  if (options.version === "2.0") {
    await fs.writeFile(path.join(pkgDir, NCX_NAME), ncxDocument(chapters, options), "utf8");
  } else {
    await fs.writeFile(path.join(pkgDir, NAV_NAME), navDocument(chapters, options), "utf8");
  }

  for (const chapter of chapters) {
    await fs.writeFile(path.join(pkgDir, chapter.fileName), chapterDocument(chapter), "utf8");
  }
}

/** ZIP 内的条目顺序。固定下来才能断言「同样输入两次产出字节相同」 */
function entryOrderOf(chapters: readonly ExcerptChapter[], version: ExportEpubVersion): string[] {
  return [
    "META-INF/container.xml",
    `${PACKAGE_DIR}/${OPF_NAME}`,
    `${PACKAGE_DIR}/${version === "2.0" ? NCX_NAME : NAV_NAME}`,
    `${PACKAGE_DIR}/${CSS_NAME}`,
    ...chapters.map((c) => `${PACKAGE_DIR}/${c.fileName}`),
  ];
}

// ---------------------------------------------------------------------------
// 文档生成
// ---------------------------------------------------------------------------

function containerXml(opfHref: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
  <rootfiles>
    <rootfile full-path="${escapeXmlAttribute(opfHref)}" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;
}

function packageDocument(
  chapters: readonly ExcerptChapter[],
  options: ExportExcerptOptions,
  now: () => Date,
): string {
  const tocItem = options.version === "2.0"
    ? `<item id="ncx" href="${NCX_NAME}" media-type="application/x-dtbncx+xml"/>`
    : `<item id="nav" href="${NAV_NAME}" media-type="application/xhtml+xml" properties="nav"/>`;

  const manifest = chapters
    .map(
      (c) =>
        `    <item id="${escapeXmlAttribute(c.id)}" href="${escapeXmlAttribute(c.fileName)}" media-type="application/xhtml+xml"/>`,
    )
    .join("\n");
  const spine = chapters
    .map((c) => `    <itemref idref="${escapeXmlAttribute(c.id)}"/>`)
    .join("\n");

  // EPUB 3 强制要求 dcterms:modified；EPUB 2 不认这个属性，写了反而是 error
  const modified = options.version === "3.0"
    ? `\n    <meta property="dcterms:modified">${isoSeconds(now())}</meta>`
    : "";
  // 作者为空时整个元素不写，而不是留一个空的 dc:creator
  const creator = options.creator.trim()
    ? `\n    <dc:creator>${escapeXml(options.creator)}</dc:creator>`
    : "";
  const spineAttributes = options.version === "2.0" ? ` toc="ncx"` : "";

  return `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="${options.version}" unique-identifier="${IDENTIFIER_ID}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="${IDENTIFIER_ID}">${escapeXml(identifierOf(options.bookId))}</dc:identifier>
    <dc:title>${escapeXml(excerptTitle(options.title))}</dc:title>${creator}
    <dc:language>zh-CN</dc:language>${modified}
  </metadata>
  <manifest>
    ${tocItem}
    <item id="css" href="${CSS_NAME}" media-type="text/css"/>
${manifest}
  </manifest>
  <spine${spineAttributes}>
${spine}
  </spine>
</package>`;
}

function navDocument(
  chapters: readonly ExcerptChapter[],
  options: ExportExcerptOptions,
): string {
  const items = chapters
    .map(
      (c) =>
        `        <li><a href="${escapeXmlAttribute(c.fileName)}">${escapeXml(c.label)}</a></li>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">
  <head>
    <title>${escapeXml(excerptTitle(options.title))} · 目录</title>
    <link rel="stylesheet" type="text/css" href="${CSS_NAME}"/>
  </head>
  <body>
    <nav epub:type="toc" id="toc">
      <h1>目录</h1>
      <ol>
${items}
      </ol>
    </nav>
  </body>
</html>`;
}

function ncxDocument(
  chapters: readonly ExcerptChapter[],
  options: ExportExcerptOptions,
): string {
  const points = chapters
    .map(
      (c, index) => `    <navPoint id="nav-${index + 1}" playOrder="${index + 1}">
      <navLabel><text>${escapeXml(c.label)}</text></navLabel>
      <content src="${escapeXmlAttribute(c.fileName)}"/>
    </navPoint>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="${escapeXmlAttribute(identifierOf(options.bookId))}"/></head>
  <docTitle><text>${escapeXml(excerptTitle(options.title))}</text></docTitle>
  <navMap>
${points}
  </navMap>
</ncx>`;
}

function chapterDocument(chapter: ExcerptChapter): string {
  const items = chapter.annotations.map((annotation) => {
    const quote = quoteOf(annotation);
    // ⚠ color 来自持久化的 index.json，可能是更新的版本写的、也可能被外部改过。
    // 必须过 isHlColor 才敢拼进 class——否则一条脏记录就能往导出的 XHTML 里
    // 注入任意 class 名。校验不过就退回无色，而不是报错。
    const colorClass = isHlColor(annotation.color)
      ? ` ${hlColorClass(annotation.color)}`
      : "";
    // 没写批注就整个不输出，不留一个空段落
    const note = annotation.body?.value
      ? `\n        <p class="nt-x-note">${escapeXml(annotation.body.value)}</p>`
      : "";
    return `      <li class="nt-x-item">
        <blockquote class="${MARK.HL_CLASS}${colorClass}">${escapeXml(quote)}</blockquote>${note}
      </li>`;
  });

  return `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN" lang="zh-CN">
  <head>
    <title>${escapeXml(chapter.label)}</title>
    <link rel="stylesheet" type="text/css" href="${CSS_NAME}"/>
  </head>
  <body class="nt-x">
    <h1>${escapeXml(chapter.label)}</h1>
    <ol class="nt-x-list">
${items.join("\n")}
    </ol>
  </body>
</html>`;
}

// ---------------------------------------------------------------------------

function excerptTitle(bookTitle: string): string {
  const trimmed = bookTitle.trim();
  return trimmed ? `${trimmed} · 我的重点` : "我的重点";
}

/** 由内容指纹派生，deterministic——同一本书导出多少次，identifier 都一样 */
function identifierOf(bookId: string): string {
  return `urn:note-tools:excerpt:${bookId}`;
}

/** 秒级 ISO。毫秒对 dcterms:modified 没有意义，去掉也让产物更稳定 */
function isoSeconds(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

function quoteOf(annotation: Annotation): string {
  const selector = annotation.target.selector.find(
    (s): s is TextQuoteSelector => s.type === "TextQuoteSelector",
  );
  return selector?.exact ?? annotation.id;
}

/**
 * 摘录本的样式。
 *
 * 四色规则从 `HL_PALETTE` 生成——这是配色表的**第三个**消费方（另两个是阅读器
 * 注入的 CSS 与带标注导出物的 nt-notes.css）。三处手写迟早漂移。
 */
const EXCERPT_CSS = `/* Note Tools excerpt styles */
.nt-x { line-height: 1.7; }
.nt-x-list { padding-inline-start: 1.4em; }
.nt-x-item { margin-block-end: 1.2em; }
.${MARK.HL_CLASS} {
  display: block;
  margin: 0;
  padding: 0.4em 0.6em;
  background: ${HL_PALETTE.amber.fill};
  border-inline-start: 0.2em solid ${HL_PALETTE.amber.border};
}
${HL_COLORS.map(
  (color) =>
    `.${MARK.HL_CLASS}.${hlColorClass(color)} { background: ${HL_PALETTE[color].fill}; border-inline-start-color: ${HL_PALETTE[color].border}; }`,
).join("\n")}
.nt-x-note {
  margin-block-start: 0.4em;
  padding-inline-start: 0.6em;
  color: #555;
}
`;

/** 供测试断言配色齐全 */
export const EXCERPT_CSS_FOR_TEST: string = EXCERPT_CSS;
export const EXCERPT_PACKAGE_DIR: string = PACKAGE_DIR;
export const EXCERPT_OPF_NAME: string = OPF_NAME;

export type { HlColor };
