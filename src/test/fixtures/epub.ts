import { promises as fs } from "node:fs";
import * as path from "node:path";
import JSZip from "jszip";
import {
  portablePackagePathKey,
  resolvePackageHref,
  validatePackagePath,
} from "../../core/epub/paths.js";
import { MIMETYPE } from "../../core/epub/ocf.js";

export type EpubFixtureVersion = "2.0" | "3.0";

export interface EpubFixtureChapterOptions {
  id?: string;
  /** 相对 OPF 所在目录的、已解码 package href。 */
  href?: string;
  title?: string;
  /** 原样放进 XHTML `<body>` 的 fragment，不会自动 escape 或包 `<p>`。 */
  body?: string;
}

export interface EpubFixtureOptions {
  version?: EpubFixtureVersion;
  title?: string;
  creator?: string;
  identifier?: string;
  fileName?: string;
  /** 相对 EPUB 包根的、已解码 OPF path。 */
  opfPath?: string;
  chapters?: EpubFixtureChapterOptions[];
}

export interface EpubFixtureChapter {
  id: string;
  href: string;
  path: string;
  title: string;
  body: string;
}

export interface EpubFixture {
  epubPath: string;
  version: EpubFixtureVersion;
  opfPath: string;
  tocPath: string;
  chapters: EpubFixtureChapter[];
}

// JSZip 用 UTC 字段写 DOS timestamp；直接用本地时区构造会让不同时区的 CI
// 产出不同字节，因此这里必须固定为 UTC instant。
const FIXED_ZIP_DATE = new Date(Date.UTC(2000, 0, 1, 0, 0, 0, 0));
const IDENTIFIER_ID = "book-id";

const DEFAULT_CHAPTERS: readonly EpubFixtureChapterOptions[] = [
  {
    title: "第一章 · 星光与 Unicode 🌌",
    body: `<h1>第一章 · 星光与 Unicode 🌌</h1>
<p id="opening">你好，世界。这里有<em>嵌套的 <strong>inline 元素</strong></em>，还有<a href="chapter-2.xhtml#code">下一章的相对链接</a>。</p>`,
  },
  {
    title: "第二章 · 代码",
    body: `<h1 id="code">第二章 · 代码</h1>
<pre>const greeting = &quot;你好，EPUB&quot;;
console.log(greeting);</pre>
<p><a href="chapter-3.xhtml">继续阅读</a></p>`,
  },
  {
    title: "第三章 · 尾声",
    body: `<h1>第三章 · 尾声</h1>
<p>多语言内容：中文、日本語、Español、emoji ✨。</p>
<p><a href="chapter-1.xhtml#opening">回到开头</a></p>`,
  },
];

/**
 * 生成一个完全动态、字节可复现的 EPUB fixture。
 *
 * ZIP entry 顺序固定为 mimetype → container → OPF → TOC → chapters；所有 entry
 * 使用固定日期，mimetype 强制 STORE，其余内容固定为 DEFLATE level 9。
 */
export async function createEpubFixture(
  directory: string,
  options: EpubFixtureOptions = {},
): Promise<EpubFixture> {
  const version = options.version ?? "3.0";
  const title = options.title ?? "可复现的 EPUB 测试书";
  const creator = options.creator ?? "Note Tools Fixture";
  const identifier = options.identifier ?? "urn:uuid:00000000-0000-4000-8000-000000000001";
  const opfPath = validatePackagePath(options.opfPath ?? "OPS/package.opf", "fixture OPF path");
  const fileName = options.fileName ?? `fixture-${version}.epub`;
  validateFileName(fileName);

  const chapters = resolveChapters(opfPath, options.chapters);
  const opfDirectory = path.posix.dirname(opfPath);
  const tocName = version === "2.0" ? "toc.ncx" : "nav.xhtml";
  const tocPath = validatePackagePath(
    opfDirectory === "." ? tocName : `${opfDirectory}/${tocName}`,
    "fixture TOC path",
  );
  assertUniquePackagePaths([
    "mimetype",
    "META-INF/container.xml",
    opfPath,
    tocPath,
    ...chapters.map((chapter) => chapter.path),
  ]);

  const zip = new JSZip();
  addZipFile(zip, "mimetype", MIMETYPE, "STORE");
  addZipFile(zip, "META-INF/container.xml", containerXml(opfPath), "DEFLATE");
  addZipFile(
    zip,
    opfPath,
    packageDocument({ version, title, creator, identifier, tocName, chapters }),
    "DEFLATE",
  );
  addZipFile(
    zip,
    tocPath,
    version === "2.0"
      ? ncxDocument(title, identifier, chapters)
      : navDocument(title, chapters),
    "DEFLATE",
  );
  for (const chapter of chapters) {
    addZipFile(zip, chapter.path, chapterDocument(chapter), "DEFLATE");
  }

  const archive = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 9 },
    platform: "UNIX",
    streamFiles: false,
  });
  await fs.mkdir(directory, { recursive: true });
  const epubPath = path.join(directory, fileName);
  await fs.writeFile(epubPath, archive);
  return { epubPath, version, opfPath, tocPath, chapters };
}

function resolveChapters(
  opfPath: string,
  configured: EpubFixtureChapterOptions[] | undefined,
): EpubFixtureChapter[] {
  const sources: readonly EpubFixtureChapterOptions[] = configured ?? DEFAULT_CHAPTERS;
  if (sources.length === 0) throw new RangeError("EPUB fixture 至少需要一个章节");

  const ids = new Set<string>();
  const packagePaths = new Map<string, string>();
  return sources.map((source, index) => {
    const ordinal = index + 1;
    const id = source.id ?? `chapter-${ordinal}`;
    if (!/^[A-Za-z_][A-Za-z0-9._-]*$/.test(id)) {
      throw new Error(`fixture chapter id 不是合法 XML ID：${JSON.stringify(id)}`);
    }
    if (ids.has(id)) throw new Error(`fixture chapter id 重复：${id}`);
    ids.add(id);

    const href = source.href ?? `Text/chapter-${ordinal}.xhtml`;
    if (href.includes("#") || href.includes("?")) {
      throw new Error(`fixture chapter href 不得包含 query 或 fragment：${JSON.stringify(href)}`);
    }
    const chapterPath = resolvePackageHref(opfPath, href, `fixture chapter ${id} href`);
    const collisionKey = portablePackagePathKey(chapterPath);
    const prior = packagePaths.get(collisionKey);
    if (prior) throw new Error(`fixture chapter path 重复：${prior} / ${chapterPath}`);
    packagePaths.set(collisionKey, chapterPath);

    const chapterTitle = source.title ?? `第 ${ordinal} 章`;
    const body = source.body ?? `<h1>${escapeXmlText(chapterTitle)}</h1>\n<p>Fixture chapter ${ordinal}</p>`;
    return { id, href, path: chapterPath, title: chapterTitle, body };
  });
}

function addZipFile(
  zip: JSZip,
  packagePath: string,
  content: string,
  compression: "STORE" | "DEFLATE",
): void {
  zip.file(packagePath, content, {
    compression,
    ...(compression === "DEFLATE" ? { compressionOptions: { level: 9 } } : {}),
    createFolders: false,
    date: new Date(FIXED_ZIP_DATE.getTime()),
    unixPermissions: 0o100644,
  });
}

function containerXml(opfPath: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
  <rootfiles>
    <rootfile full-path="${escapeXmlAttribute(encodePathReference(opfPath))}" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;
}

function packageDocument(input: {
  version: EpubFixtureVersion;
  title: string;
  creator: string;
  identifier: string;
  tocName: string;
  chapters: EpubFixtureChapter[];
}): string {
  const tocItem = input.version === "2.0"
    ? `<item id="ncx" href="${input.tocName}" media-type="application/x-dtbncx+xml"/>`
    : `<item id="nav" href="${input.tocName}" media-type="application/xhtml+xml" properties="nav"/>`;
  const manifest = input.chapters
    .map(
      (chapter) =>
        `<item id="${escapeXmlAttribute(chapter.id)}" href="${escapeXmlAttribute(encodePathReference(chapter.href))}" media-type="application/xhtml+xml"/>`,
    )
    .join("\n    ");
  const spine = input.chapters
    .map((chapter) => `<itemref idref="${escapeXmlAttribute(chapter.id)}"/>`)
    .join("\n    ");
  const modified = input.version === "3.0"
    ? `\n    <meta property="dcterms:modified">2000-01-01T00:00:00Z</meta>`
    : "";
  const spineAttributes = input.version === "2.0" ? ` toc="ncx"` : "";

  return `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="${input.version}" unique-identifier="${IDENTIFIER_ID}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="${IDENTIFIER_ID}">${escapeXmlText(input.identifier)}</dc:identifier>
    <dc:title>${escapeXmlText(input.title)}</dc:title>
    <dc:creator>${escapeXmlText(input.creator)}</dc:creator>
    <dc:language>zh-CN</dc:language>${modified}
  </metadata>
  <manifest>
    ${tocItem}
    ${manifest}
  </manifest>
  <spine${spineAttributes}>
    ${spine}
  </spine>
</package>`;
}

function ncxDocument(
  title: string,
  identifier: string,
  chapters: EpubFixtureChapter[],
): string {
  const points = chapters
    .map(
      (chapter, index) => `    <navPoint id="nav-${index + 1}" playOrder="${index + 1}">
      <navLabel><text>${escapeXmlText(chapter.title)}</text></navLabel>
      <content src="${escapeXmlAttribute(encodePathReference(chapter.href))}"/>
    </navPoint>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="${escapeXmlAttribute(identifier)}"/></head>
  <docTitle><text>${escapeXmlText(title)}</text></docTitle>
  <navMap>
${points}
  </navMap>
</ncx>`;
}

function navDocument(title: string, chapters: EpubFixtureChapter[]): string {
  const items = chapters
    .map(
      (chapter) =>
        `        <li><a href="${escapeXmlAttribute(encodePathReference(chapter.href))}">${escapeXmlText(chapter.title)}</a></li>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">
  <head><title>${escapeXmlText(title)} · 目录</title></head>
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

function chapterDocument(chapter: EpubFixtureChapter): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN" lang="zh-CN">
  <head><title>${escapeXmlText(chapter.title)}</title></head>
  <body>
${chapter.body}
  </body>
</html>`;
}

function encodePathReference(value: string): string {
  return value.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeXmlAttribute(value: string): string {
  return escapeXmlText(value).replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function validateFileName(fileName: string): void {
  if (
    fileName === "" ||
    fileName === "." ||
    fileName === ".." ||
    fileName.includes("/") ||
    fileName.includes("\\") ||
    path.basename(fileName) !== fileName
  ) {
    throw new Error(`fixture fileName 必须是单个文件名：${JSON.stringify(fileName)}`);
  }
}

function assertUniquePackagePaths(packagePaths: string[]): void {
  const seen = new Map<string, string>();
  for (const packagePath of packagePaths) {
    const key = portablePackagePathKey(packagePath);
    const prior = seen.get(key);
    if (prior) throw new Error(`fixture package path 冲突：${prior} / ${packagePath}`);
    seen.set(key, packagePath);
  }
}
