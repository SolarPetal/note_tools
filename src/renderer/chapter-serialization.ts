/**
 * Serialize a chapter from a clean clone of the live reader document.
 *
 * Reader-only decoration must never leak into the EPUB, while highlights and
 * notes are durable book content and must remain.  All cleanup therefore runs
 * on a clone; the document displayed in the iframe is left untouched.
 */

import {
  DECOR_CODE_PREFIX,
  READER_STYLE_MARKER,
  READER_STYLE_MARKER_VALUE,
  READER_STYLE_ID,
  looksLikeLeakedReaderCss,
} from "../core/epub/marks.js";
import { undecorateClone } from "./codeblock.js";

const XML_DECLARATION = '<?xml version="1.0" encoding="utf-8"?>';
const ACTIVE_CLASS = "nt-active";

/**
 * Return write-ready XHTML without mutating the live chapter document.
 *
 * Reader styles are removed only when they carry the explicit
 * `data-nt-transient="reader-style"` ownership marker.  An unmarked publisher
 * style is preserved even if its id happens to be `nt-reader-style`.
 */
export function serializeChapterDocument(doc: Document): string {
  const clone = undecorateClone(doc);
  removeReaderOnlyState(clone);

  const serializer = new XMLSerializer();
  const doctype = doc.doctype
    ? `${serializer.serializeToString(doc.doctype)}\n`
    : "";

  return `${XML_DECLARATION}\n${doctype}${serializer.serializeToString(clone.documentElement)}`;
}

function removeReaderOnlyState(doc: Document): void {
  const elements = collectElements(doc.documentElement);

  for (const element of elements) {
    if (isReaderStyle(element)) {
      element.parentNode?.removeChild(element);
      continue;
    }

    element.removeAttribute("data-nt-decorated");
    removeReaderClasses(element);
  }
}

function isReaderStyle(element: Element): boolean {
  const name = (element.localName || element.nodeName).toLowerCase();
  if (name !== "style") return false;

  if (element.getAttribute(READER_STYLE_MARKER) === READER_STYLE_MARKER_VALUE) return true;

  // 历史泄漏：旧版注入时还没有所有权标记，那段 CSS 被写进了书里。
  // 三条件同时满足才删（我们的 id + 缺标记 + 带 app 私有选择器），
  // 出版商自带的同名 style 仍原样保留——那条不变量有对抗性测试锁着。
  return (
    element.getAttribute("id") === READER_STYLE_ID &&
    looksLikeLeakedReaderCss(element.textContent ?? "")
  );
}

function removeReaderClasses(element: Element): void {
  const raw = element.getAttribute("class");
  if (!raw) return;

  const classes = raw.split(/\s+/).filter(Boolean);
  const kept = classes.filter((name) =>
    name !== ACTIVE_CLASS && !name.startsWith(DECOR_CODE_PREFIX),
  );

  if (kept.length === classes.length) return;
  if (kept.length > 0) element.setAttribute("class", kept.join(" "));
  else element.removeAttribute("class");
}

function collectElements(root: Element | null): Element[] {
  if (!root) return [];

  const elements: Element[] = [];
  const visit = (node: Node): void => {
    if (node.nodeType === 1) elements.push(node as Element);
    for (const child of Array.from(node.childNodes ?? [])) visit(child);
  };

  visit(root);
  return elements;
}
