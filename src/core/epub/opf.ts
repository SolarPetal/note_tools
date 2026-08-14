/**
 * OPF (package document) 解析。
 *
 * OPF 是 EPUB 的总目录：manifest 登记包里有哪些文件，spine 规定按什么顺序读。
 *
 * ⚠ 两条容易踩的：
 *   - **文件在包里但 manifest 没登记 → 阅读器根本不会渲染它**（epubcheck `OPF_003`）。
 *     导出时往包里塞索引页和 CSS，必须同步登记，否则页面「明明在却打不开」，极难自查。
 *   - manifest 的 `href` 相对于 **OPF 所在目录**，不是包根目录。
 */

import { DOMParser } from "@xmldom/xmldom";
import {
  decodeEpubPathRef,
  resolvePackageHref,
  validatePackagePath,
} from "./paths.js";

export const OPF_NS = "http://www.idpf.org/2007/opf";
export const DC_NS = "http://purl.org/dc/elements/1.1/";

export interface ManifestItem {
  id: string;
  /** 相对 OPF 所在目录 */
  href: string;
  mediaType: string;
  /** EPUB 3 的 properties，如 "nav" / "mathml" */
  properties?: string;
  /** 远程资源只保留元数据，绝不会映射到本地 workspace。 */
  remote: boolean;
}

export interface OpfDoc {
  /** "2.0" | "3.0" —— 决定索引页挂 toc.ncx 还是 nav.xhtml */
  version: string;
  title: string;
  creator: string;
  /** dc:identifier。**不要拿它当书的主键**，同书不同源的值不一样 */
  identifier: string;
  language: string;
  manifest: ManifestItem[];
  /** spine 的 idref 序列，即阅读顺序 */
  spine: string[];
  /** spine@toc 指向的 NCX 的 manifest id（EPUB 2） */
  ncxId: string | null;
  /** manifest 中 properties 含 nav 的项的 id（EPUB 3） */
  navId: string | null;
}

export function parseOpf(xml: string): OpfDoc {
  const doc = new DOMParser().parseFromString(xml, "application/xml") as unknown as Document;

  const pkg = tag(doc, "package", OPF_NS)[0];
  if (!pkg) throw new Error("OPF 里找不到 <package> 元素");

  const manifest: ManifestItem[] = [];
  for (const el of tag(doc, "item", OPF_NS)) {
    const id = el.getAttribute("id");
    const href = el.getAttribute("href");
    if (!id || !href) continue;
    const props = el.getAttribute("properties");
    const remote = isRemoteResourceHref(href);
    manifest.push({
      id,
      href: remote ? href : decodeEpubPathRef(href, `OPF manifest item ${id}@href`),
      mediaType: el.getAttribute("media-type") ?? "",
      ...(props ? { properties: props } : {}),
      remote,
    });
  }

  const spine: string[] = [];
  for (const el of tag(doc, "itemref", OPF_NS)) {
    const idref = el.getAttribute("idref");
    if (idref) spine.push(idref);
  }

  const spineEl = tag(doc, "spine", OPF_NS)[0];
  const ncxId = spineEl?.getAttribute("toc") || null;
  const navId = manifest.find(
    (m) => !m.remote && m.properties?.split(/\s+/).includes("nav"),
  )?.id ?? null;

  return {
    version: pkg.getAttribute("version") ?? "2.0",
    title: dcText(doc, "title"),
    creator: dcText(doc, "creator"),
    identifier: dcText(doc, "identifier"),
    language: dcText(doc, "language"),
    manifest,
    spine,
    ncxId,
    navId,
  };
}

/** 按 spine 顺序解析出内容文档的 href 列表（相对 OPF 目录） */
export function spineHrefs(opf: OpfDoc): string[] {
  const byId = new Map(opf.manifest.map((m) => [m.id, m]));
  const out: string[] = [];
  for (const idref of opf.spine) {
    const item = byId.get(idref);
    if (!item) continue;
    if (item.remote) throw new Error(`spine 不能引用远程资源：${item.href}`);
    out.push(item.href);
  }
  return out;
}

/** OPF 所在目录，用于把 manifest 的 href 换算成包内路径 */
export function opfDir(opfPath: string): string {
  const canonical = validatePackagePath(opfPath, "OPF path");
  const i = canonical.lastIndexOf("/");
  return i < 0 ? "" : canonical.slice(0, i);
}

/** manifest href → 包内绝对路径 */
export function resolveHref(opfPath: string, href: string): string {
  return resolvePackageHref(opfPath, href, "OPF manifest href");
}

function isRemoteResourceHref(href: string): boolean {
  try {
    const url = new URL(href);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------

/**
 * 取标签。优先按命名空间取；有些书的 OPF 没正确声明命名空间，
 * 这时退回按标签名取——宁可宽容，也别对着一本能正常阅读的书说「不合法」。
 */
function tag(doc: Document, name: string, ns: string): Element[] {
  const byNs = Array.from(doc.getElementsByTagNameNS(ns, name)) as unknown as Element[];
  if (byNs.length > 0) return byNs;
  return Array.from(doc.getElementsByTagName(name)) as unknown as Element[];
}

function dcText(doc: Document, name: string): string {
  const byNs = doc.getElementsByTagNameNS(DC_NS, name);
  const el = byNs.length > 0 ? byNs[0] : doc.getElementsByTagName(`dc:${name}`)[0];
  return el?.textContent?.trim() ?? "";
}
