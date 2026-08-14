/**
 * 正文零篡改断言——整个项目的「尺子」。
 *
 * 我们会往 XHTML 里注入三种标记：
 *   - `span.nt-hl`   高亮，包裹**已有**文字        → 校验时 unwrap（保留内容）
 *   - `a.nt-ref`     批注引用符 ✎，是**新增**内容   → 校验时整体删除
 *   - `aside.nt-note` 批注本体，是**新增**内容      → 校验时整体删除
 *
 * 把这三种标记剥干净之后，正文纯文本必须与原书**逐字相同**。
 *
 * 为什么非要有这条断言：跨元素选区的 DOM 切分（splitText + 逐段包裹）出错时
 * 是**静默**的——最典型的是吃掉一个空格，或把 `&nbsp;` 变成普通空格。
 * 肉眼翻一百页也看不出来，只有逐字比对能抓住。
 */

import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { MARK, ELEMENT_NODE, TEXT_NODE, CDATA_NODE } from "./marks.js";

// 常量的定义在 marks.ts（零依赖，浏览器侧也要用），这里转出以保持既有 import 路径可用
export { MARK, EPUB_OPS_NS } from "./marks.js";

export interface IntegrityResult {
  ok: boolean;
  /** 首个差异的字符下标；ok 为 true 时是 -1 */
  diffAt: number;
  /** 人类可读的差异说明，ok 为 true 时为空串 */
  detail: string;
}

/**
 * 断言「剥离标记后的正文」与原文逐字相同。
 *
 * @param originalXhtml 原书 XHTML（未经我们改动）
 * @param markedXhtml   注入标记后的 XHTML
 */
export function assertBodyUnchanged(
  originalXhtml: string,
  markedXhtml: string,
): IntegrityResult {
  const expected = extractText(originalXhtml, { strip: false });
  const actual = extractText(markedXhtml, { strip: true });

  if (expected === actual) {
    return { ok: true, diffAt: -1, detail: "" };
  }

  const at = firstDiffIndex(expected, actual);
  return {
    ok: false,
    diffAt: at,
    detail: formatDiff(expected, actual, at),
  };
}

/**
 * 提取 XHTML 的正文纯文本。
 *
 * `strip` 为 true 时先剥离我们注入的全部标记。
 */
export function extractText(xhtml: string, opts: { strip: boolean }): string {
  const doc = parseXhtml(xhtml);
  if (opts.strip) stripMarks(doc);
  const body = firstElementByTagName(doc, "body") ?? doc.documentElement;
  return body ? textContentOf(body) : "";
}

/**
 * 断言两份**都可能已带标记**的 XHTML，剥离标记后正文相同。
 *
 * 保存时用这个而不是 {@link assertBodyUnchanged}：盘上那份已经带着之前划的高亮，
 * 拿它当「原文」直接比会两边基准不一致（左侧不剥、右侧剥），正常保存都会被误判成篡改。
 */
export function assertMarkedBodyUnchanged(before: string, after: string): IntegrityResult {
  const a = extractText(before, { strip: true });
  const b = extractText(after, { strip: true });
  if (a === b) return { ok: true, diffAt: -1, detail: "" };

  const at = firstDiffIndex(a, b);
  return { ok: false, diffAt: at, detail: formatDiff(a, b, at) };
}

/** 就地剥离全部注入标记。导出「纯净版」时也能复用。 */
export function stripMarks(doc: Document): void {
  // 先删新增节点，再 unwrap 包裹层——顺序无所谓，但先删能少遍历一些节点
  for (const cls of [MARK.REF_CLASS, MARK.NOTE_CLASS]) {
    for (const el of collectByClass(doc, cls)) {
      el.parentNode?.removeChild(el);
    }
  }
  for (const el of collectByClass(doc, MARK.HL_CLASS)) {
    unwrap(el);
  }
}

/** 把元素的子节点提升到父节点原位，然后删除该元素 */
export function unwrap(el: Element): void {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) {
    parent.insertBefore(el.firstChild, el);
  }
  parent.removeChild(el);
}

export function parseXhtml(xhtml: string): Document {
  const errors: string[] = [];
  const parser = new DOMParser({
    // xmldom 默认把错误打到 console，这里收集起来交给调用方判断
    onError: (level, msg) => {
      if (level === "error" || level === "fatalError") errors.push(msg);
    },
  });
  // 以 XHTML（严格 XML）模式解析：EPUB 的 content document 本来就必须是 well-formed XML，
  // 用 text/html 宽容模式解析会掩盖问题，序列化回去反而可能写出不合法的文件。
  const doc = parser.parseFromString(xhtml, "application/xhtml+xml") as unknown as Document;
  if (errors.length > 0) {
    throw new Error(`XHTML 解析失败：\n${errors.join("\n")}`);
  }
  return doc;
}

export function serializeXhtml(doc: Document): string {
  return new XMLSerializer().serializeToString(doc as never);
}

// ---------------------------------------------------------------------------
// 内部工具：@xmldom/xmldom 没有 querySelectorAll / classList，只能手工遍历
// ---------------------------------------------------------------------------

function collectByClass(doc: Document, cls: string): Element[] {
  const out: Element[] = [];
  walkElements(doc.documentElement, (el) => {
    if (hasClass(el, cls)) out.push(el);
  });
  return out;
}

function hasClass(el: Element, cls: string): boolean {
  const raw = el.getAttribute?.("class");
  if (!raw) return false;
  return raw.split(/\s+/).includes(cls);
}

function walkElements(node: Node | null, visit: (el: Element) => void): void {
  if (!node) return;
  // 先收集子节点快照：visit 里可能会改动 DOM
  const children = Array.from(node.childNodes ?? []);
  if (node.nodeType === ELEMENT_NODE) {
    visit(node as Element);
  }
  for (const child of children) {
    walkElements(child, visit);
  }
}

function firstElementByTagName(doc: Document, tag: string): Element | null {
  const list = doc.getElementsByTagName(tag);
  return list.length > 0 ? (list[0] as unknown as Element) : null;
}

/** xmldom 的 textContent 在部分节点上不可靠，自己递归拼 */
function textContentOf(node: Node): string {
  if (node.nodeType === TEXT_NODE || node.nodeType === CDATA_NODE) {
    return node.nodeValue ?? "";
  }
  let out = "";
  for (const child of Array.from(node.childNodes ?? [])) {
    out += textContentOf(child);
  }
  return out;
}

function firstDiffIndex(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return i;
  }
  return a.length === b.length ? -1 : n;
}

function formatDiff(expected: string, actual: string, at: number): string {
  const ctx = 40;
  const from = Math.max(0, at - ctx);
  const show = (s: string) => JSON.stringify(s.slice(from, at + ctx));
  return [
    `正文在第 ${at} 个字符处发生变化（原文 ${expected.length} 字，剥离后 ${actual.length} 字）`,
    `  原文: ${show(expected)}`,
    `  实际: ${show(actual)}`,
  ].join("\n");
}
