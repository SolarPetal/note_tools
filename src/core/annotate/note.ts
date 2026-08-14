/**
 * 批注的注入与移除。
 *
 * ## 表示方式：EPUB 3 popup footnote
 *
 * ```html
 * <p>……<span class="nt-hl" id="hl-042">调用者和被调用者共同完成</span><a
 *    epub:type="noteref" href="#note-042" class="nt-ref"><sup>✎</sup></a>，因此……</p>
 *
 * <aside epub:type="footnote" id="note-042" class="nt-note">
 *   <p>这里和 x86-64 的 red zone 有关，回头查 §3.7.4</p>
 * </aside>
 * ```
 *
 * 支持 popup 的阅读器（Apple Books / Thorium / Kobo / calibre viewer）点 ✎ 弹窗显示，
 * 不跳页、不打断阅读。
 *
 * ⚠ **但 popup 是 EPUB 3 特性，不能依赖它。** 样本书是 EPUB 2.0，
 * 那些阅读器会忽略 `epub:type`。所以设计基线是**普通锚点跳转必须完全可用**，
 * popup 只是 EPUB 3 上的增强。
 *
 * ⚠ `epub:type` 依赖根节点声明 `xmlns:epub`。很多书没有，注入时必须补——
 * 否则序列化出来的 XHTML 不合法，epubcheck 直接报错。
 */

import { MARK, EPUB_OPS_NS, XHTML_NS, XMLNS_NS, ELEMENT_NODE } from "../epub/marks.js";

/** 批注引用符的显示字符。用 ✎ 而非 [1]，避免和书里原有的脚注编号混淆 */
export const NOTE_MARKER = "✎";

export interface AttachNoteOptions {
  /** 引用符文字，默认 {@link NOTE_MARKER} */
  marker?: string;
}

/**
 * 给某组高亮挂上批注。
 *
 * 引用符插在该组**最后一个** span 之后（读到高亮末尾才看到 ✎，符合阅读直觉）；
 * 批注本体追加到 `<body>` 末尾——不插在段落中间，免得破坏原有的块级结构。
 *
 * 同一组重复调用会**覆盖**已有批注，保证幂等。
 */
export function attachNote(
  root: Element,
  groupId: string,
  text: string,
  opts: AttachNoteOptions = {},
): void {
  const doc = root.ownerDocument;
  if (!doc) throw new Error("元素不属于任何文档");

  const spans = spansOfGroup(root, groupId);
  if (spans.length === 0) {
    throw new Error(`找不到高亮组 ${groupId}，无法挂批注`);
  }

  ensureEpubNamespace(doc);
  detachNote(root, groupId); // 先清旧的，保证幂等

  const noteId = `note-${groupId}`;

  // ① 引用符
  const ref = doc.createElementNS(XHTML_NS, "a");
  ref.setAttribute("class", MARK.REF_CLASS);
  ref.setAttribute("href", `#${noteId}`);
  ref.setAttributeNS(EPUB_OPS_NS, "epub:type", "noteref");
  const sup = doc.createElementNS(XHTML_NS, "sup");
  sup.appendChild(doc.createTextNode(opts.marker ?? NOTE_MARKER));
  ref.appendChild(sup);

  const last = spans[spans.length - 1]!;
  last.parentNode?.insertBefore(ref, last.nextSibling);

  // ② 批注本体
  const aside = doc.createElementNS(XHTML_NS, "aside");
  aside.setAttribute("class", MARK.NOTE_CLASS);
  aside.setAttribute("id", noteId);
  aside.setAttributeNS(EPUB_OPS_NS, "epub:type", "footnote");

  const p = doc.createElementNS(XHTML_NS, "p");
  p.appendChild(doc.createTextNode(text));
  aside.appendChild(p);

  const body = doc.getElementsByTagName("body")[0] ?? doc.documentElement;
  body?.appendChild(aside);
}

/** 摘掉某组的批注（引用符 + 本体）。返回是否真的摘到了东西 */
export function detachNote(root: Element, groupId: string): boolean {
  const doc = root.ownerDocument;
  if (!doc) return false;
  const noteId = `note-${groupId}`;
  let removed = false;

  for (const el of collectElements(root, (e) => {
    const cls = classOf(e);
    if (cls.includes(MARK.NOTE_CLASS)) return e.getAttribute("id") === noteId;
    if (cls.includes(MARK.REF_CLASS)) return e.getAttribute("href") === `#${noteId}`;
    return false;
  })) {
    el.parentNode?.removeChild(el);
    removed = true;
  }
  return removed;
}

/** 读回某组的批注文字；没有则返回 null */
export function readNote(root: Element, groupId: string): string | null {
  const noteId = `note-${groupId}`;
  const found = collectElements(
    root,
    (e) => classOf(e).includes(MARK.NOTE_CLASS) && e.getAttribute("id") === noteId,
  )[0];
  return found ? (found.textContent ?? "").trim() : null;
}

/** 按文档序取出某组的全部 span */
export function spansOfGroup(root: Element, groupId: string): Element[] {
  return collectElements(
    root,
    (e) => classOf(e).includes(MARK.HL_CLASS) && e.getAttribute("data-hl") === groupId,
  );
}

/**
 * 确保根元素声明了 `xmlns:epub`。
 *
 * 没有这行声明，`epub:type` 就是个未绑定前缀的属性——XHTML 不合法，
 * epubcheck 报错，部分阅读器直接拒绝渲染整个文档。
 */
export function ensureEpubNamespace(doc: Document): void {
  const root = doc.documentElement;
  if (!root) return;
  if (root.getAttribute("xmlns:epub")) return;
  root.setAttributeNS(XMLNS_NS, "xmlns:epub", EPUB_OPS_NS);
}

// ---------------------------------------------------------------------------

function classOf(el: Element): string[] {
  const raw = el.getAttribute?.("class");
  return raw ? raw.split(/\s+/) : [];
}

function collectElements(root: Node, pred: (el: Element) => boolean): Element[] {
  const out: Element[] = [];
  const walk = (n: Node | null): void => {
    if (!n) return;
    const children = Array.from(n.childNodes ?? []);
    if (n.nodeType === ELEMENT_NODE && pred(n as Element)) out.push(n as Element);
    for (const c of children) walk(c);
  };
  // 从整个文档走，因为批注本体挂在 body 末尾，可能不在 root 的子树里
  walk(root.ownerDocument?.documentElement ?? root);
  return out;
}
