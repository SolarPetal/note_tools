import * as path from "node:path";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { resolveHref, OPF_NS, type ManifestItem } from "../epub/opf.js";
import { decodeEpubPathRef, resolvePackageHref } from "../epub/paths.js";
import { EPUB_OPS_NS, XHTML_NS, ELEMENT_NODE } from "../epub/marks.js";

const NCX_NS = "http://www.daisy.org/z3986/2005/ncx/";

export const HIGHLIGHTS_HREF = "note-tools/highlights.xhtml";
export const NOTES_CSS_HREF = "note-tools/nt-notes.css";
export const HIGHLIGHTS_LABEL = "◆ 我的重点";

export type ExportEpubVersion = "2.0" | "3.0";
export type ExportTocKind = "ncx" | "nav";

export interface PackageExportUpdate {
  xml: string;
  version: ExportEpubVersion;
  tocKind: ExportTocKind;
  tocPath: string;
  highlightsPath: string;
  cssPath: string;
}

/** 把导出资源幂等登记到 OPF，并保证 highlights 在 spine 中只出现一次。 */
export function upsertExportPackage(xml: string, opfPath: string): PackageExportUpdate {
  const doc = parseXml(xml, "OPF");
  const { root: pkg, namespace } = documentRootNamespace(doc, "package", OPF_NS, "OPF");
  const version = normalizeVersion(pkg.getAttribute("version") ?? "2.0");
  let manifest = firstDirectChildByNamespace(pkg, "manifest", namespace);
  let spine = firstDirectChildByNamespace(pkg, "spine", namespace);
  const manifestItems = manifest ? readManifestItems(manifest, namespace) : [];
  const navId = manifestItems.find(
    (item) => !item.remote && item.properties?.split(/\s+/).includes("nav"),
  )?.id ?? null;
  const ncxId = spine?.getAttribute("toc") || null;
  const tocItem = findTocItem(manifestItems, version, navId, ncxId);
  if (!tocItem || tocItem.remote) {
    throw new Error(version === "2.0" ? "EPUB 2 缺少可用的 NCX" : "EPUB 3 缺少可用的 nav 文档");
  }

  const tocPath = resolveHref(opfPath, tocItem.href);
  const highlightsPath = resolveHref(opfPath, HIGHLIGHTS_HREF);
  const cssPath = resolveHref(opfPath, NOTES_CSS_HREF);
  if (!manifest) {
    manifest = createNamespacedElement(doc, "manifest", namespace);
    pkg.insertBefore(manifest, spine ?? null);
  }
  if (!spine) {
    spine = createNamespacedElement(doc, "spine", namespace);
    pkg.appendChild(spine);
  }

  const highlights = upsertManifestItem({
    doc,
    manifest,
    opfPath,
    targetPath: highlightsPath,
    href: HIGHLIGHTS_HREF,
    baseId: "note-tools-highlights",
    mediaType: "application/xhtml+xml",
    namespace,
  });
  upsertManifestItem({
    doc,
    manifest,
    opfPath,
    targetPath: cssPath,
    href: NOTES_CSS_HREF,
    baseId: "note-tools-css",
    mediaType: "text/css",
    namespace,
  });

  const currentManifestIds = new Set(
    directChildrenByNamespace(manifest, "item", namespace)
      .map((item) => item.getAttribute("id"))
      .filter((id): id is string => !!id),
  );
  const staleHighlightIds = new Set(
    highlights.previousIds.filter(
      (id) => id !== highlights.id && !currentManifestIds.has(id),
    ),
  );
  for (const itemref of directChildrenByNamespace(spine, "itemref", namespace)) {
    const idref = itemref.getAttribute("idref") ?? "";
    if (idref === highlights.id || staleHighlightIds.has(idref)) {
      spine.removeChild(itemref);
    }
  }
  const itemref = createNamespacedElement(doc, "itemref", namespace);
  itemref.setAttribute("idref", highlights.id);
  spine.appendChild(itemref);

  return {
    xml: serialize(doc),
    version,
    tocKind: version === "2.0" ? "ncx" : "nav",
    tocPath,
    highlightsPath,
    cssPath,
  };
}

/** 在 NCX/nav 中唯一追加“我的重点”；NCX 会重排全部 navPoint 的 playOrder。 */
export function upsertHighlightsNavigation(
  xml: string,
  kind: ExportTocKind,
  tocPath: string,
  highlightsPath: string,
): string {
  const doc = parseXml(xml, kind === "ncx" ? "NCX" : "nav XHTML");
  const href = relativePackageHref(tocPath, highlightsPath);
  if (kind === "ncx") upsertNcxEntry(doc, tocPath, highlightsPath, href);
  else upsertNavEntry(doc, tocPath, highlightsPath, href);
  return serialize(doc);
}

function upsertNcxEntry(
  doc: Document,
  tocPath: string,
  highlightsPath: string,
  href: string,
): void {
  const { root, namespace } = documentRootNamespace(doc, "ncx", NCX_NS, "NCX");
  const navMap = allByNamespace(root, "navMap", namespace)[0] ?? null;
  if (!navMap) throw new Error("NCX 中找不到 <navMap>");

  for (const point of allByNamespace(navMap, "navPoint", namespace)) {
    const src = firstDirectChildByNamespace(
      point,
      "content",
      namespace,
    )?.getAttribute("src") ?? "";
    if (hrefPointsTo(src, tocPath, highlightsPath)) {
      point.parentNode?.removeChild(point);
    }
  }

  const usedIds = new Set(
    allByNamespace(navMap, "navPoint", namespace)
      .map((point) => point.getAttribute("id"))
      .filter((id): id is string => !!id),
  );
  const point = createNamespacedElement(doc, "navPoint", namespace);
  point.setAttribute("id", uniqueId("note-tools-highlights", usedIds));
  const label = createNamespacedElement(doc, "navLabel", namespace);
  const text = createNamespacedElement(doc, "text", namespace);
  text.appendChild(doc.createTextNode(HIGHLIGHTS_LABEL));
  label.appendChild(text);
  const content = createNamespacedElement(doc, "content", namespace);
  content.setAttribute("src", href);
  point.appendChild(label);
  point.appendChild(content);
  navMap.appendChild(point);

  allByNamespace(navMap, "navPoint", namespace).forEach((navPoint, index) => {
    navPoint.setAttribute("playOrder", String(index + 1));
  });
}

function upsertNavEntry(
  doc: Document,
  tocPath: string,
  highlightsPath: string,
  href: string,
): void {
  const { root, namespace } = documentRootNamespace(doc, "html", XHTML_NS, "nav XHTML");
  const navs = allByNamespace(root, "nav", namespace);
  const tocNav = navs.find((nav) => epubTypeOf(nav).split(/\s+/).includes("toc"));
  if (!tocNav) throw new Error('EPUB 3 nav 文档中找不到 epub:type="toc" 的 <nav>');

  let list = firstDirectChildByNamespace(tocNav, "ol", namespace);
  if (!list) {
    list = createNamespacedElement(doc, "ol", namespace);
    tocNav.appendChild(list);
  }

  for (const item of allByNamespace(list, "li", namespace)) {
    const anchor = firstDirectChildByNamespace(item, "a", namespace);
    const target = anchor?.getAttribute("href") ?? "";
    if (hrefPointsTo(target, tocPath, highlightsPath)) {
      item.parentNode?.removeChild(item);
    }
  }

  const item = createNamespacedElement(doc, "li", namespace);
  const anchor = createNamespacedElement(doc, "a", namespace);
  anchor.setAttribute("href", href);
  anchor.appendChild(doc.createTextNode(HIGHLIGHTS_LABEL));
  item.appendChild(anchor);
  list.appendChild(item);
}

interface ManifestUpsertInput {
  doc: Document;
  manifest: Element;
  opfPath: string;
  targetPath: string;
  href: string;
  baseId: string;
  mediaType: string;
  namespace: string | null;
}

function upsertManifestItem(input: ManifestUpsertInput): { id: string; previousIds: string[] } {
  const items = directChildrenByNamespace(input.manifest, "item", input.namespace);
  const targets = items.filter((item) => manifestItemTargets(item, input.opfPath, input.targetPath));
  let chosen = targets[0];
  if (!chosen) {
    chosen = createNamespacedElement(input.doc, "item", input.namespace);
    input.manifest.appendChild(chosen);
  }

  const previousIds = targets
    .map((item) => item.getAttribute("id"))
    .filter((id): id is string => !!id);
  for (const duplicate of targets.slice(1)) duplicate.parentNode?.removeChild(duplicate);

  const occupied = new Set(
    directChildrenByNamespace(input.manifest, "item", input.namespace)
      .filter((item) => item !== chosen)
      .map((item) => item.getAttribute("id"))
      .filter((id): id is string => !!id),
  );
  const currentId = chosen.getAttribute("id") ?? "";
  const id = currentId && !occupied.has(currentId)
    ? currentId
    : uniqueId(input.baseId, occupied);
  chosen.setAttribute("id", id);
  chosen.setAttribute("href", encodePathReference(input.href));
  chosen.setAttribute("media-type", input.mediaType);
  chosen.removeAttribute("properties");
  return { id, previousIds };
}

function manifestItemTargets(item: Element, opfPath: string, targetPath: string): boolean {
  const raw = item.getAttribute("href");
  if (!raw) return false;
  try {
    const decoded = decodeEpubPathRef(raw, "export manifest href");
    return resolvePackageHref(opfPath, decoded, "export manifest href") === targetPath;
  } catch {
    return false;
  }
}

function readManifestItems(
  manifest: Element,
  namespace: string | null,
): ManifestItem[] {
  const out: ManifestItem[] = [];
  for (const item of directChildrenByNamespace(manifest, "item", namespace)) {
    const id = item.getAttribute("id");
    const rawHref = item.getAttribute("href");
    if (!id || !rawHref) continue;
    const properties = item.getAttribute("properties");
    const remote = isRemoteResourceHref(rawHref);
    out.push({
      id,
      href: remote ? rawHref : decodeEpubPathRef(rawHref, `OPF manifest item ${id}@href`),
      mediaType: item.getAttribute("media-type") ?? "",
      ...(properties ? { properties } : {}),
      remote,
    });
  }
  return out;
}

function isRemoteResourceHref(href: string): boolean {
  try {
    const url = new URL(href);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function findTocItem(
  manifest: ManifestItem[],
  version: ExportEpubVersion,
  navId: string | null,
  ncxId: string | null,
): ManifestItem | undefined {
  if (version === "3.0") {
    return manifest.find((item) => item.id === navId)
      ?? manifest.find((item) => item.properties?.split(/\s+/).includes("nav"));
  }
  return manifest.find((item) => item.id === ncxId)
    ?? manifest.find((item) => item.mediaType === "application/x-dtbncx+xml");
}

function normalizeVersion(version: string): ExportEpubVersion {
  if (version.startsWith("2")) return "2.0";
  if (version.startsWith("3")) return "3.0";
  throw new Error(`不支持的 EPUB 版本：${version}`);
}

function hrefPointsTo(rawHref: string, basePath: string, targetPath: string): boolean {
  const rawPath = rawHref.split("#", 1)[0] ?? "";
  if (!rawPath) return false;
  try {
    const decoded = decodeEpubPathRef(rawPath, "export TOC href");
    return resolvePackageHref(basePath, decoded, "export TOC href") === targetPath;
  } catch {
    return false;
  }
}

export function relativePackageHref(fromFile: string, toFile: string): string {
  const fromDirectory = path.posix.dirname(fromFile);
  const relative = path.posix.relative(fromDirectory === "." ? "" : fromDirectory, toFile);
  if (!relative) throw new Error(`无法为同一路径生成相对链接：${fromFile}`);
  return encodePathReference(relative);
}

function encodePathReference(value: string): string {
  return value.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

function epubTypeOf(element: Element): string {
  const namespaced = element.getAttributeNS?.(EPUB_OPS_NS, "type") ?? "";
  if (namespaced) return namespaced;
  // namespace-less 兼容文档可以退回普通 type；绝不能按前缀字面量读取
  // `epub:type`，因为 epub 前缀可能被局部重绑到 foreign namespace。
  return namespaceOf(element) === null ? (element.getAttribute("type") ?? "") : "";
}

function uniqueId(base: string, occupied: Set<string>): string {
  if (!occupied.has(base)) return base;
  let suffix = 2;
  while (occupied.has(`${base}-${suffix}`)) suffix++;
  return `${base}-${suffix}`;
}

function parseXml(xml: string, label: string): Document {
  const errors: string[] = [];
  const doc = new DOMParser({
    onError: (level, message) => {
      if (level === "error" || level === "fatalError") errors.push(message);
    },
  }).parseFromString(xml, "application/xml") as unknown as Document;
  if (errors.length > 0) throw new Error(`${label} 解析失败：\n${errors.join("\n")}`);
  return doc;
}

function serialize(doc: Document): string {
  return new XMLSerializer().serializeToString(doc as never);
}

function createNamespacedElement(
  doc: Document,
  localName: string,
  namespace: string | null,
): Element {
  return namespace === null
    ? doc.createElement(localName)
    : doc.createElementNS(namespace, localName) as unknown as Element;
}

function documentRootNamespace(
  doc: Document,
  localName: string,
  standardNamespace: string,
  label: string,
): { root: Element; namespace: string | null } {
  const root = doc.documentElement;
  if (!root || localNameOf(root) !== localName) {
    throw new Error(`${label} 的根元素必须是 <${localName}>`);
  }
  const namespace = namespaceOf(root);
  if (namespace !== null && namespace !== standardNamespace) {
    throw new Error(`${label} 的根元素使用了不支持的 namespace：${namespace}`);
  }
  return { root, namespace };
}

function firstDirectChildByNamespace(
  parent: Element,
  localName: string,
  namespace: string | null,
): Element | null {
  return directChildrenByNamespace(parent, localName, namespace)[0] ?? null;
}

function directChildren(parent: Element, localName: string): Element[] {
  const out: Element[] = [];
  for (const child of Array.from(parent.childNodes ?? [])) {
    if (child.nodeType === ELEMENT_NODE && localNameOf(child as Element) === localName) {
      out.push(child as Element);
    }
  }
  return out;
}

function directChildrenByNamespace(
  parent: Element,
  localName: string,
  namespace: string | null,
): Element[] {
  return directChildren(parent, localName).filter(
    (element) => namespaceOf(element) === namespace,
  );
}

function allByNamespace(
  root: Node | null,
  localName: string,
  namespace: string | null,
): Element[] {
  const out: Element[] = [];
  const visit = (node: Node | null): void => {
    if (!node) return;
    if (node.nodeType === ELEMENT_NODE) {
      const element = node as Element;
      if (localNameOf(element) === localName && namespaceOf(element) === namespace) {
        out.push(element);
      }
    }
    for (const child of Array.from(node.childNodes ?? [])) visit(child);
  };
  visit(root);
  return out;
}

function localNameOf(element: Element): string {
  return element.localName || element.nodeName.replace(/^.*:/, "");
}

function namespaceOf(element: Element): string | null {
  return element.namespaceURI || null;
}
