/**
 * 目录（TOC）解析。
 *
 * EPUB 2 用 `toc.ncx`，EPUB 3 用带 `properties="nav"` 的 XHTML 导航文档。
 * 样本书是 EPUB 2.0，所以 NCX 这条路必须走通。
 *
 * 导出时往目录里加「◆ 我的重点」也走这里，两个版本各插各的。
 */

import { DOMParser } from "@xmldom/xmldom";
import { ELEMENT_NODE, EPUB_OPS_NS } from "./marks.js";

export interface TocEntry {
  label: string;
  /** 相对目录文件自身，保留 XML 中的 URI encoding，可能带 #fragment。 */
  href: string;
  level: number;
  children: TocEntry[];
}

/** 解析 EPUB 2 的 NCX */
export function parseNcx(xml: string): TocEntry[] {
  const doc = new DOMParser().parseFromString(xml, "application/xml") as unknown as Document;
  const namespace = namespaceOf(doc.documentElement);
  const navMap = allElementsByName(doc.documentElement, "navMap", namespace)[0];
  if (!navMap) return [];
  return childNavPoints(navMap, 0, namespace);
}

function childNavPoints(parent: Element, level: number, namespace: string | null): TocEntry[] {
  const out: TocEntry[] = [];
  for (const child of Array.from(parent.childNodes ?? [])) {
    if (child.nodeType !== ELEMENT_NODE) continue;
    const el = child as Element;
    if (localName(el) !== "navPoint" || namespaceOf(el) !== namespace) continue;

    const label = firstText(el, "navLabel", namespace);
    const src = firstChildByName(el, "content", namespace)?.getAttribute("src") ?? "";
    out.push({
      label: label || "(未命名)",
      // 这里只解析目录结构，不做 percent decode。路径消费方会在越界校验前
      // 统一解码一次；在这里先解会让 `%2520` 之类合法文件名被二次解码。
      href: src,
      level,
      children: childNavPoints(el, level + 1, namespace),
    });
  }
  return out;
}

/** 解析 EPUB 3 的 nav 文档（取 epub:type="toc" 的那个 ol） */
export function parseNav(xhtml: string): TocEntry[] {
  const doc = new DOMParser().parseFromString(xhtml, "application/xhtml+xml") as unknown as Document;
  const namespace = namespaceOf(doc.documentElement);
  const navs = allElementsByName(doc.documentElement, "nav", namespace);
  const tocNav =
    navs.find((nav) => epubTypeOf(nav, namespace).split(/\s+/).includes("toc")) ?? navs[0];
  if (!tocNav) return [];

  const ol = firstChildByName(tocNav, "ol", namespace);
  return ol ? parseOl(ol, 0, namespace) : [];
}

function parseOl(ol: Element, level: number, namespace: string | null): TocEntry[] {
  const out: TocEntry[] = [];
  for (const li of childrenByName(ol, "li", namespace)) {
    const a = firstChildByName(li, "a", namespace)
      ?? firstChildByName(li, "span", namespace);
    if (!a) continue;
    const nested = firstChildByName(li, "ol", namespace);
    out.push({
      label: (a.textContent ?? "").trim() || "(未命名)",
      href: a.getAttribute("href") ?? "",
      level,
      children: nested ? parseOl(nested, level + 1, namespace) : [],
    });
  }
  return out;
}

/** 摊平成一维列表，保留 level 供 UI 缩进 */
export function flattenToc(entries: TocEntry[]): TocEntry[] {
  const out: TocEntry[] = [];
  const walk = (list: TocEntry[]): void => {
    for (const e of list) {
      out.push(e);
      walk(e.children);
    }
  };
  walk(entries);
  return out;
}

/** 去掉 href 里的 #fragment，得到纯文件路径 */
export function hrefPath(href: string): string {
  const i = href.indexOf("#");
  return i < 0 ? href : href.slice(0, i);
}

// ---------------------------------------------------------------------------

function localName(el: Element): string {
  return el.nodeName.replace(/^.*:/, "");
}

function childrenByName(
  parent: Element,
  name: string,
  namespace: string | null,
): Element[] {
  const out: Element[] = [];
  for (const child of Array.from(parent.childNodes ?? [])) {
    if (child.nodeType === ELEMENT_NODE) {
      const element = child as Element;
      if (localName(element) === name && namespaceOf(element) === namespace) out.push(element);
    }
  }
  return out;
}

function firstChildByName(
  parent: Element,
  name: string,
  namespace: string | null,
): Element | null {
  return childrenByName(parent, name, namespace)[0] ?? null;
}

function firstText(el: Element, containerName: string, namespace: string | null): string {
  const container = firstChildByName(el, containerName, namespace);
  return container ? (container.textContent ?? "").trim() : "";
}

function allElementsByName(
  root: Node | null,
  name: string,
  namespace: string | null,
): Element[] {
  const out: Element[] = [];
  const visit = (node: Node | null): void => {
    if (!node) return;
    if (node.nodeType === ELEMENT_NODE) {
      const element = node as Element;
      if (localName(element) === name && namespaceOf(element) === namespace) out.push(element);
    }
    for (const child of Array.from(node.childNodes ?? [])) visit(child);
  };
  visit(root);
  return out;
}

function epubTypeOf(element: Element, documentNamespace: string | null): string {
  const namespaced = element.getAttributeNS?.(EPUB_OPS_NS, "type") ?? "";
  if (namespaced) return namespaced;
  return documentNamespace === null ? (element.getAttribute("type") ?? "") : "";
}

function namespaceOf(element: Element | null): string | null {
  return element?.namespaceURI || null;
}
