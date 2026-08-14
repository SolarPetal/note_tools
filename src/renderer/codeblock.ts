/**
 * 代码块显示层装饰。
 *
 * ## 铁律：一个字符都不许改
 *
 * 这里做的全是**纯视觉**处理——语法高亮把 token 包进 span，缩进压缩把前导空格
 * 包进 span 再用 CSS 缩小显示宽度。空格还是那些空格，换行还是那些换行，
 * `textContent` 逐字不变。
 *
 * 为什么不能真的重排代码：标注是烧进原书 XHTML 的，正文一旦变了，
 * 划过的重点就和书里的原文对不上。整套设计的地基就在「零篡改」这三个字上。
 *
 * 写盘前会调 {@link undecorateClone} 卸妆，书里永远是原始内容。
 *
 * ## 这一层只管 DOM
 *
 * 语言识别、排版判定与切词全在 `src/core/codehl/`——那是纯字符串逻辑，可以脱离
 * 浏览器跑 Vitest。这里只负责把 token 流变成 span、以及把 span 还原回文本。
 */

import { DECOR_PREFIX, DECOR_CODE_PREFIX, XHTML_NS, TEXT_NODE, ELEMENT_NODE } from "../core/epub/marks.js";
import { analyzeCode, columnBucket, type CodeAnalysis } from "../core/codehl/index.js";

/**
 * 装饰一个 `<pre>`。幂等：已装饰过的直接跳过。
 *
 * 打三类 class，都以 `nt-code` 开头，因此卸妆时被前缀匹配一网打尽：
 *   - `nt-code-lang-<id>`  语言，决定配色作用域
 *   - `nt-code-wrap` / `nt-code-columns`  排版策略
 *   - `nt-code-cols-<N>`   字号档位，仅保列时需要
 */
export function decoratePre(pre: Element): void {
  if (pre.getAttribute("data-nt-decorated") === "1") return;
  const doc = pre.ownerDocument;
  if (!doc) return;

  const text = pre.textContent ?? "";
  const analysis = analyzeCode(text);

  pre.setAttribute("data-nt-decorated", "1");
  addClass(pre, "nt-code");
  addClass(pre, `nt-code-lang-${analysis.languageId}`);
  addClass(pre, `nt-code-${analysis.layout}`);

  // 保列时靠字号自适应装下长行，而不是甩给用户一条横向滚动条
  if (analysis.layout === "columns") {
    const bucket = columnBucket(analysis.columns);
    if (bucket !== null) addClass(pre, `nt-code-cols-${bucket}`);
  }

  for (const node of textNodesIn(pre)) {
    if (!analysis.shouldTokenize) break;
    // 已经在装饰里的不重复处理。高亮内部**不**跳过：nt-hl 是持久标记，
    // 装饰只 unwrap nt-d-*，往返仍能还原；显示交给 pre.nt-code .nt-hl 规则。
    if (hasAncestorClass(node, DECOR_PREFIX)) continue;
    tokenizeInto(node, doc, analysis);
  }
}

/** 装饰整篇文档里的所有代码块 */
export function decorateAll(doc: Document): number {
  const pres = Array.from(doc.getElementsByTagName("pre")) as unknown as Element[];
  for (const pre of pres) decoratePre(pre);
  return pres.length;
}

/**
 * 在**克隆**的文档上卸妆，返回可安全写盘的根元素。
 *
 * 为什么克隆：屏幕上的装饰得留着，不能为了保存把用户正看的页面拆了。
 */
export function undecorateClone(doc: Document): Document {
  const clone = doc.cloneNode(true) as Document;
  undecorate(clone.documentElement);
  return clone;
}

/** 就地卸妆：unwrap 全部装饰 span，摘掉 `<pre>` 上的标记 class 与属性 */
export function undecorate(root: Element | null): void {
  if (!root) return;

  for (const el of collect(root, (e) => classesOf(e).some((c) => c.startsWith(DECOR_PREFIX)))) {
    unwrap(el);
  }

  for (const pre of collect(root, (e) => e.nodeName.toLowerCase() === "pre")) {
    pre.removeAttribute("data-nt-decorated");
    const kept = classesOf(pre).filter((c) => !c.startsWith(DECOR_CODE_PREFIX));
    if (kept.length > 0) pre.setAttribute("class", kept.join(" "));
    else pre.removeAttribute("class");
  }

  mergeAdjacentText(root);
}

// ---------------------------------------------------------------------------

/** 把一个文本节点切成 token 并原地替换 */
function tokenizeInto(node: Text, doc: Document, analysis: CodeAnalysis): void {
  const tokens = analysis.spec.tokenize(node.data);
  // 全是普通文本就别白折腾 DOM
  if (!tokens.some((t) => t.type !== null)) return;

  const frag = doc.createDocumentFragment();
  for (const t of tokens) {
    if (t.type === null) {
      frag.appendChild(doc.createTextNode(t.text));
      continue;
    }
    const span = doc.createElementNS(XHTML_NS, "span");
    span.setAttribute("class", `${DECOR_PREFIX}${t.type}`);
    span.appendChild(doc.createTextNode(t.text));
    frag.appendChild(span);
  }
  node.parentNode?.replaceChild(frag, node);
}

function classesOf(el: Element): string[] {
  const raw = el.getAttribute?.("class");
  return raw ? raw.split(/\s+/).filter(Boolean) : [];
}

function addClass(el: Element, cls: string): void {
  const list = classesOf(el);
  if (!list.includes(cls)) el.setAttribute("class", [...list, cls].join(" "));
}

function unwrap(el: Element): void {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  parent.removeChild(el);
}

function collect(root: Node, pred: (el: Element) => boolean): Element[] {
  const out: Element[] = [];
  const walk = (n: Node | null): void => {
    if (!n) return;
    const kids = Array.from(n.childNodes ?? []);
    if (n.nodeType === ELEMENT_NODE && pred(n as Element)) out.push(n as Element);
    for (const k of kids) walk(k);
  };
  walk(root);
  return out;
}

function textNodesIn(root: Node): Text[] {
  const out: Text[] = [];
  const walk = (n: Node | null): void => {
    if (!n) return;
    if (n.nodeType === TEXT_NODE) { out.push(n as Text); return; }
    for (const k of Array.from(n.childNodes ?? [])) walk(k);
  };
  walk(root);
  return out;
}

function hasAncestorClass(node: Node, prefix: string): boolean {
  let cur: Node | null = node.parentNode;
  while (cur && cur.nodeType === ELEMENT_NODE) {
    if (classesOf(cur as Element).some((c) => c.startsWith(prefix))) return true;
    cur = cur.parentNode;
  }
  return false;
}

/** 卸妆后相邻文本节点会碎成一片，合并回去，免得反复装饰-卸妆堆积碎片 */
function mergeAdjacentText(root: Node): void {
  const elements = [root, ...collect(root, () => true)];
  for (const el of elements) {
    let child = el.firstChild;
    while (child) {
      const next: ChildNode | null = child.nextSibling;
      if (child.nodeType === TEXT_NODE) {
        const t = child as Text;
        if (t.data === "") { el.removeChild(t); }
        else if (next && next.nodeType === TEXT_NODE) {
          t.data += (next as Text).data;
          el.removeChild(next);
          continue;
        }
      }
      child = next;
    }
  }
}
