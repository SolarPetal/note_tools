import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { rebuildFromWorkspace, type Annotation, type TextQuoteSelector } from "../annotate/store.js";
import { packEpub } from "../epub/ocf.js";
import { parseOpf, resolveHref, type OpfDoc } from "../epub/opf.js";
import {
  decodeEpubPathRef,
  resolvePackageHref,
  toWorkspacePath,
  validatePackagePath,
} from "../epub/paths.js";
import { parseXhtml, serializeXhtml } from "../epub/integrity.js";
import {
  EPUB2_GROUP_CLASS_PREFIX,
  EPUB_OPS_NS,
  XHTML_NS,
  ELEMENT_NODE,
  MARK,
  epub2GroupClassToken,
  groupIdFromEpub2Classes,
  READER_STYLE_ID,
  READER_STYLE_MARKER,
  READER_STYLE_MARKER_VALUE,
  looksLikeLeakedReaderCss,
  HL_COLORS,
  DEFAULT_HL_COLOR,
  hlColorClass,
  isHlColor,
} from "../epub/marks.js";
import { HL_PALETTE } from "../annotate/palette.js";
import {
  assertDestinationAllowed,
  assertNoFilesystemLinks,
  assertWorkspaceDirectory,
  chapterLabelsFromToc,
  escapeXml,
  escapeXmlAttribute,
  isMissingFileError,
} from "./shared.js";
import { flattenToc, hrefPath, parseNav, parseNcx } from "../epub/toc.js";
import {
  NOTES_CSS_HREF,
  relativePackageHref,
  upsertExportPackage,
  upsertHighlightsNavigation,
  type ExportEpubVersion,
  type ExportTocKind,
} from "./package.js";

export interface ExportAnnotatedEpubOptions {
  workspaceRoot: string;
  opfPath: string;
  bookDir: string;
  destination: string;
}

export interface ExportAnnotatedEpubResult {
  annotationCount: number;
  warnings: string[];
}

/**
 * 从工作副本导出带重点索引的新 EPUB。
 *
 * 所有变换都发生在一次性 stage 中；原 workspace 只读，最终输出交给 packEpub
 * 原子替换。无论成功或失败，stage 都会在 finally 中清理。
 */
export async function exportAnnotatedEpub(
  options: ExportAnnotatedEpubOptions,
): Promise<ExportAnnotatedEpubResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const destination = path.resolve(options.destination);
  const bookDir = path.resolve(options.bookDir);
  const opfPath = validatePackagePath(options.opfPath, "export OPF path");
  await assertWorkspaceDirectory(workspaceRoot);
  await assertDestinationAllowed(workspaceRoot, bookDir, destination);
  await assertNoFilesystemLinks(workspaceRoot, "workspace");

  const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "note-tools-export-"));
  const stageRoot = path.join(temporaryRoot, "workspace");
  try {
    await fs.cp(workspaceRoot, stageRoot, {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
    await assertNoFilesystemLinks(stageRoot, "export stage");

    const opfFile = toWorkspacePath(stageRoot, opfPath);
    const originalOpfXml = await fs.readFile(opfFile, "utf8");
    const packageUpdate = upsertExportPackage(originalOpfXml, opfPath);
    // 先在 stage 中消歧 manifest ID，避免重复 ID 把 spine 重定向到旧索引页。
    // 此时尚未改写任何 XHTML，重建仍然以章节内容为真相源。
    await fs.writeFile(opfFile, packageUpdate.xml, "utf8");
    const opf = parseOpf(packageUpdate.xml);
    const rebuilt = await rebuildFromWorkspace(stageRoot, opfPath);
    const tocFile = toWorkspacePath(stageRoot, packageUpdate.tocPath);
    const tocXml = await fs.readFile(tocFile, "utf8");
    const chapterLabels = chapterLabelsFromToc(
      tocXml,
      packageUpdate.tocKind,
      packageUpdate.tocPath,
    );

    await updateStageChapters({
      stageRoot,
      opfPath,
      opf,
      version: packageUpdate.version,
      highlightsPath: packageUpdate.highlightsPath,
      cssPath: packageUpdate.cssPath,
      annotations: rebuilt.annotations,
    });
    await writeExportAssets(
      stageRoot,
      opfPath,
      packageUpdate.highlightsPath,
      packageUpdate.cssPath,
      packageUpdate.version,
      rebuilt.annotations,
      chapterLabels,
    );
    await fs.writeFile(
      tocFile,
      upsertHighlightsNavigation(
        tocXml,
        packageUpdate.tocKind,
        packageUpdate.tocPath,
        packageUpdate.highlightsPath,
      ),
      "utf8",
    );

    await assertDestinationAllowed(workspaceRoot, bookDir, destination);
    await packEpub(stageRoot, destination);
    return { annotationCount: rebuilt.annotations.length, warnings: rebuilt.warnings };
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true }).catch(() => {});
  }
}

interface UpdateStageChaptersInput {
  stageRoot: string;
  opfPath: string;
  opf: OpfDoc;
  version: ExportEpubVersion;
  highlightsPath: string;
  cssPath: string;
  annotations: Annotation[];
}

const EMPTY_GROUP_IDS: ReadonlySet<string> = new Set<string>();

async function updateStageChapters(input: UpdateStageChaptersInput): Promise<void> {
  const groupsByChapter = new Map<string, Set<string>>();
  for (const annotation of input.annotations) {
    const chapterPath = resolveHref(input.opfPath, annotation.chapter);
    let groups = groupsByChapter.get(chapterPath);
    if (!groups) {
      groups = new Set<string>();
      groupsByChapter.set(chapterPath, groups);
    }
    groups.add(annotation.id);
  }
  const manifestById = new Map(input.opf.manifest.map((item) => [item.id, item]));

  for (const idref of input.opf.spine) {
    const item = manifestById.get(idref);
    if (!item || item.remote || item.mediaType !== "application/xhtml+xml") continue;
    const chapterPath = resolveHref(input.opfPath, item.href);
    if (chapterPath === input.highlightsPath) continue;

    const chapterFile = toWorkspacePath(input.stageRoot, chapterPath);
    let xhtml: string;
    try {
      xhtml = await fs.readFile(chapterFile, "utf8");
    } catch (error) {
      if (isMissingFileError(error)) continue;
      throw error;
    }

    const ownedGroups = groupsByChapter.get(chapterPath) ?? EMPTY_GROUP_IDS;
    const annotated = ownedGroups.size > 0;
    // 第三个条件是导出侧的污染兜底：历史泄漏的阅读器 CSS 里有 `.nt-note { display: none }`，
    // 而导出用的 nt-notes.css 从没给 .nt-note 设过 display——层叠里没有竞争者，
    // 用户自己写的批注会在导出的书里**完全不可见**。这一章即便零标注也必须进解析分支。
    const shouldParse =
      annotated || xhtml.includes(NOTES_CSS_HREF) || xhtml.includes(READER_STYLE_ID);
    if (!shouldParse) continue;

    const updated = updateChapterDocument(
      xhtml,
      chapterPath,
      input.cssPath,
      annotated,
      input.version,
      ownedGroups,
    );
    if (updated !== xhtml) await fs.writeFile(chapterFile, updated, "utf8");
  }
}

function updateChapterDocument(
  xhtml: string,
  chapterPath: string,
  cssPath: string,
  annotated: boolean,
  version: ExportEpubVersion,
  ownedGroups: ReadonlySet<string>,
): string {
  const doc = parseXhtml(xhtml);
  stripLeakedReaderStyles(doc);
  upsertChapterStylesheet(doc, chapterPath, cssPath, annotated);
  if (version === "2.0") downgradeEpub2Notes(doc, ownedGroups);
  return serializeXhtml(doc);
}

/**
 * 剥掉历史泄漏进工作副本的阅读器 CSS，绝不让它进导出物。
 *
 * 判定与 renderer 侧同口径：我们的 id + 缺所有权标记 + 内容带 app 私有选择器，
 * 三条件缺一不可。只作用于 stage，工作副本全程只读。
 */
function stripLeakedReaderStyles(doc: Document): void {
  for (const el of allElements(doc.documentElement, "style")) {
    if (el.getAttribute(READER_STYLE_MARKER) === READER_STYLE_MARKER_VALUE) continue;
    if (el.getAttribute("id") !== READER_STYLE_ID) continue;
    if (!looksLikeLeakedReaderCss(el.textContent ?? "")) continue;
    el.parentNode?.removeChild(el);
  }
}

function upsertChapterStylesheet(
  doc: Document,
  chapterPath: string,
  cssPath: string,
  annotated: boolean,
): void {
  const matching = allElements(doc.documentElement, "link").filter((link) => {
    const raw = link.getAttribute("href") ?? "";
    if (!raw) return false;
    try {
      const decoded = decodeEpubPathRef(raw, "export chapter stylesheet href");
      return resolvePackageHref(chapterPath, decoded, "export chapter stylesheet href") === cssPath;
    } catch {
      return false;
    }
  });

  if (!annotated) {
    for (const link of matching) link.parentNode?.removeChild(link);
    return;
  }

  let link = matching[0];
  for (const duplicate of matching.slice(1)) duplicate.parentNode?.removeChild(duplicate);
  if (!link) {
    link = doc.createElementNS(XHTML_NS, "link") as unknown as Element;
    ensureHead(doc).appendChild(link);
  }
  link.setAttribute("rel", "stylesheet");
  link.setAttribute("type", "text/css");
  link.setAttribute("href", relativePackageHref(chapterPath, cssPath));
}

function downgradeEpub2Notes(doc: Document, ownedGroups: ReadonlySet<string>): void {
  for (const element of allElements(doc.documentElement)) {
    const classes = classNames(element);
    if (classes.includes(MARK.HL_CLASS)) {
      const groupId = element.getAttribute("data-hl") || groupIdFromEpub2Classes(classes);
      if (groupId !== null && ownedGroups.has(groupId)) {
        const canonicalClasses = classes.filter(
          (className) => !className.startsWith(EPUB2_GROUP_CLASS_PREFIX),
        );
        canonicalClasses.push(epub2GroupClassToken(groupId));
        element.setAttribute("class", [...new Set(canonicalClasses)].join(" "));
        element.removeAttribute("data-hl");
      }
    }

    const refGroup = classes.includes(MARK.REF_CLASS)
      ? ownedGroupFromReference(element, ownedGroups)
      : null;
    const noteGroup = classes.includes(MARK.NOTE_CLASS)
      ? ownedGroupFromNote(element, ownedGroups)
      : null;
    if (refGroup === null && noteGroup === null) continue;

    element.removeAttribute("epub:type");
    element.removeAttributeNS?.(EPUB_OPS_NS, "type");
    if (noteGroup !== null && localNameOf(element) === "aside") {
      replaceElementName(element, "div");
    }
  }
}

function ownedGroupFromReference(
  element: Element,
  ownedGroups: ReadonlySet<string>,
): string | null {
  const href = element.getAttribute("href") ?? "";
  for (const groupId of ownedGroups) {
    if (href === `#note-${groupId}`) return groupId;
  }
  return null;
}

function ownedGroupFromNote(
  element: Element,
  ownedGroups: ReadonlySet<string>,
): string | null {
  const id = element.getAttribute("id") ?? "";
  for (const groupId of ownedGroups) {
    if (id === `note-${groupId}`) return groupId;
  }
  return null;
}

function replaceElementName(element: Element, localName: string): Element {
  const doc = element.ownerDocument;
  if (!doc) throw new Error("XHTML 元素不属于任何文档");
  const replacement = doc.createElementNS(
    element.namespaceURI ?? XHTML_NS,
    localName,
  ) as unknown as Element;
  for (const attribute of Array.from(element.attributes ?? [])) {
    if (attribute.namespaceURI) {
      replacement.setAttributeNS(attribute.namespaceURI, attribute.nodeName, attribute.value);
    } else {
      replacement.setAttribute(attribute.nodeName, attribute.value);
    }
  }
  while (element.firstChild) replacement.appendChild(element.firstChild);
  element.parentNode?.replaceChild(replacement, element);
  return replacement;
}

function ensureHead(doc: Document): Element {
  const existing = allElements(doc.documentElement, "head")[0];
  if (existing) return existing;
  const root = doc.documentElement;
  if (!root) throw new Error("XHTML 文档没有根元素");
  const head = doc.createElementNS(root.namespaceURI ?? XHTML_NS, "head") as unknown as Element;
  const body = allElements(root, "body")[0];
  root.insertBefore(head, body ?? root.firstChild);
  return head;
}

async function writeExportAssets(
  stageRoot: string,
  opfPath: string,
  highlightsPath: string,
  cssPath: string,
  version: ExportEpubVersion,
  annotations: Annotation[],
  chapterLabels: ReadonlyMap<string, string>,
): Promise<void> {
  const highlightsFile = toWorkspacePath(stageRoot, highlightsPath);
  const cssFile = toWorkspacePath(stageRoot, cssPath);
  await fs.mkdir(path.dirname(highlightsFile), { recursive: true });
  await fs.writeFile(
    highlightsFile,
    highlightsDocument(opfPath, highlightsPath, version, annotations, chapterLabels),
    "utf8",
  );
  await fs.writeFile(cssFile, NOTES_CSS, "utf8");
}

function highlightsDocument(
  opfPath: string,
  highlightsPath: string,
  version: ExportEpubVersion,
  annotations: Annotation[],
  chapterLabels: ReadonlyMap<string, string>,
): string {
  const groups = groupAnnotations(opfPath, annotations, chapterLabels);
  const groupContainer = version === "2.0" ? "div" : "section";
  const sections = groups.map((group) => {
    const entries = group.annotations.map((annotation) => {
      const chapterHref = relativePackageHref(highlightsPath, group.chapterPath);
      const href = `${chapterHref}#${encodeURIComponent(annotation.anchorId)}`;
      const exact = annotation.target.selector.find(
        (selector): selector is TextQuoteSelector => selector.type === "TextQuoteSelector",
      )?.exact ?? annotation.id;
      const note = annotation.body?.value
        ? `\n          <p class="nt-index-note">${escapeXml(annotation.body.value)}</p>`
        : "";
      // 索引页的引文也带上颜色，这样「我的重点」那一页本身就能看出分级。
      // ⚠ annotation.color 来自持久化的 index.json，必须过 isHlColor 校验才敢
      // 拼进 class——不然一条脏记录就能往导出的 XHTML 里注入任意 class 名。
      const colorClass = isHlColor(annotation.color)
        ? ` class="${MARK.HL_CLASS} ${hlColorClass(annotation.color)}"`
        : "";
      return `        <li>
          <p><a href="${escapeXmlAttribute(href)}"><q${colorClass}>${escapeXml(exact)}</q></a></p>${note}
        </li>`;
    });
    return `    <${groupContainer} class="nt-index-chapter">
      <h2>${escapeXml(group.label)}</h2>
      <ol class="nt-index-list">
${entries.join("\n")}
      </ol>
    </${groupContainer}>`;
  });
  const contents = sections.length > 0
    ? sections.join("\n")
    : `<p class="nt-index-empty">这本书还没有重点。</p>`;

  return `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN" lang="zh-CN">
  <head>
    <title>我的重点</title>
    <link rel="stylesheet" type="text/css" href="${path.posix.basename(NOTES_CSS_HREF)}"/>
  </head>
  <body class="nt-index">
    <h1>◆ 我的重点</h1>
    ${contents}
  </body>
</html>`;
}

interface AnnotationGroup {
  chapterPath: string;
  label: string;
  annotations: Annotation[];
}

function groupAnnotations(
  opfPath: string,
  annotations: Annotation[],
  chapterLabels: ReadonlyMap<string, string>,
): AnnotationGroup[] {
  const byPath = new Map<string, AnnotationGroup>();
  for (const annotation of annotations) {
    const chapterPath = resolveHref(opfPath, annotation.chapter);
    let group = byPath.get(chapterPath);
    if (!group) {
      group = {
        chapterPath,
        label: chapterLabels.get(chapterPath) ?? annotation.chapter,
        annotations: [],
      };
      byPath.set(chapterPath, group);
    }
    group.annotations.push(annotation);
  }
  return [...byPath.values()];
}

/**
 * 四色高亮在导出物里的规则，由配色表生成。
 *
 * 与渲染进程那份**必须同源**——分开手写迟早漂移，症状是「屏幕上是蓝的、
 * 导出的书里是黄的」，而且要等用户拿别的阅读器打开才会发现。
 */
const HL_COLOR_CSS = HL_COLORS.map(
  (color) => `.${MARK.HL_CLASS}.${hlColorClass(color)} { background: ${HL_PALETTE[color].fill}; }`,
).join("\n");

const NOTES_CSS = `/* Note Tools export styles */
.nt-hl { background: ${HL_PALETTE[DEFAULT_HL_COLOR].fill}; color: inherit; }
${HL_COLOR_CSS}
.nt-ref { margin-inline-start: 0.15em; font-size: 0.8em; text-decoration: none; }
.nt-note { margin: 1em 0; padding: 0.75em 1em; border-inline-start: 0.25em solid #d5a900; }
.nt-index { line-height: 1.6; }
.nt-index-list { padding-inline-start: 1.5em; }
.nt-index-note { margin-block-start: 0.25em; color: #555; }
`;

function allElements(root: Node | null, onlyLocalName?: string): Element[] {
  const out: Element[] = [];
  const visit = (node: Node | null): void => {
    if (!node) return;
    if (
      node.nodeType === ELEMENT_NODE &&
      (onlyLocalName === undefined || localNameOf(node as Element) === onlyLocalName)
    ) {
      out.push(node as Element);
    }
    for (const child of Array.from(node.childNodes ?? [])) visit(child);
  };
  visit(root);
  return out;
}

function localNameOf(element: Element): string {
  return element.localName || element.nodeName.replace(/^.*:/, "");
}

function classNames(element: Element): string[] {
  const value = element.getAttribute("class") ?? "";
  return value.split(/\s+/).filter(Boolean);
}
