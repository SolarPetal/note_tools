/**
 * 跨元素选区的 DOM 切分——整个项目最硬的一块。
 *
 * ## 为什么难
 *
 * 用户随手一划，选区很可能长这样：
 *
 *   <p>这段话讲了<em>重要概念</em>，然后继续</p>
 *   <p>下一段也划进去</p>
 *
 * 从「讲了」中间起，穿过 <em>，跨过段落边界，停在「下一段」中间。
 * `range.surroundContents()` 在这种情况下直接抛 InvalidStateError——
 * 因为它要求选区的首尾在同一个父节点里。
 *
 * ## 做法
 *
 *   1. 把首尾两个 TextNode 按 offset 切开（splitText）
 *   2. 收集选区覆盖的所有 TextNode
 *   3. 每个 TextNode **各包一个 span**，各自留在原来的父元素里
 *   4. 同组 span 共享 data-hl，只有第一个带 id（锚点必须唯一）
 *
 * ## 设计约束：不依赖浏览器
 *
 * 本模块只用 DOM Level 2 的接口，在 @xmldom/xmldom 里也能跑。
 * 这样「划 500 处随机选区，每次断言正文一字不差」可以在 Node 里做，
 * 不用开窗口点 500 下。浏览器侧的 Selection 给出的正是 (node, offset)，直接对接。
 */

import {
  MARK,
  XHTML_NS,
  ELEMENT_NODE,
  TEXT_NODE,
  groupIdFromEpub2Classes,
  hlColorClass,
  hlColorFromClasses,
  isHlColorClass,
  type HlColor,
} from "../epub/marks.js";

/** 文本位置：某个文本节点内的第 offset 个字符处 */
export interface TextPos {
  node: Text;
  offset: number;
}

export interface HighlightOptions {
  /** 高亮组 id。跨元素切出的多个 span 共享此值 */
  groupId: string;
  /** 锚点 id，只打在第一个 span 上；省略则用 `hl-${groupId}` */
  anchorId?: string;
  /** 额外 class，追加在 nt-hl 之后 */
  extraClass?: string;
}

export interface HighlightResult {
  /** 创建的全部 span，按文档序 */
  spans: Element[];
  /** 锚点 id（第一个 span 的 id） */
  anchorId: string;
  /** 被高亮的纯文本，用于生成 TextQuoteSelector.exact */
  text: string;
}

/**
 * 嵌套层数上限。
 *
 * 一句 → 一个从句 → 一个短语 → 一个词，四层对真实阅读够用；再深只会让 DOM
 * 膨胀，而且叠加区的色带挤在一起，人眼也分不出是几层。
 */
export const MAX_HIGHLIGHT_DEPTH = 4;

export class OverlapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OverlapError";
  }
}

/**
 * 在 [start, end) 区间上施加高亮。
 *
 * 端点顺序颠倒（用户从后往前划）会自动纠正。
 *
 * 允许与已有高亮相交：相交部分会形成**嵌套 span**（新的包在旧的里面），
 * 每个 span 仍然只属于一组，所以按组删除、按组取引文都不受影响。
 * 叠到 {@link MAX_HIGHLIGHT_DEPTH} 层以上时抛 {@link OverlapError}。
 */
export function applyHighlight(
  start: TextPos,
  end: TextPos,
  opts: HighlightOptions,
): HighlightResult {
  const doc = start.node.ownerDocument;
  if (!doc) throw new Error("文本节点不属于任何文档");
  const root = doc.documentElement;
  if (!root) throw new Error("文档没有根元素");

  const [s, e] = orderPositions(root, start, end);

  if (s.node === e.node && s.offset === e.offset) {
    throw new Error("空选区");
  }

  // ⚠ 深度检查必须在切分**之前**：切分会改变结构，查晚了 DOM 已经被切碎，
  // 一次被拒的操作会留下一地碎片。这条约束与原先的重叠检查同源。
  assertDepthWithinLimit(root, s, e);

  const sameNode = s.node === e.node;

  // ① 先切尾：s 和 e 在同一节点时，先切尾才不会让 e.offset 失效
  let endNode = e.node;
  if (e.offset <= 0) {
    // 选区正好停在某节点的开头 → 该节点不参与高亮，退到前一个文本节点
    const prev = previousTextNode(root, e.node);
    if (!prev) throw new Error("选区终点无效");
    endNode = prev;
  } else if (e.offset < e.node.data.length) {
    splitTextNode(e.node, e.offset); // 后半留给原文，前半（e.node）参与高亮
    endNode = e.node;
  }

  // ② 再切头
  let startNode = s.node;
  if (s.offset > 0) {
    if (s.offset >= s.node.data.length) {
      // 选区从某节点末尾开始 → 该节点不参与，前进到下一个文本节点
      const next = nextTextNode(root, s.node);
      if (!next) throw new Error("选区起点无效");
      startNode = next;
    } else {
      startNode = splitTextNode(s.node, s.offset);
      // 首尾同节点时，第二刀把「尾切之后的前半」又切成了两段，
      // 中段（startNode）才是真正的选区；endNode 此刻还指着 start 之前的部分，必须跟上。
      if (sameNode) endNode = startNode;
    }
  }

  // ③ 收集区间内全部文本节点
  const targets = collectBetween(root, startNode, endNode);

  // ④ 逐个包裹
  const anchorId = opts.anchorId ?? `hl-${opts.groupId}`;
  const className = opts.extraClass ? `${MARK.HL_CLASS} ${opts.extraClass}` : MARK.HL_CLASS;
  const spans: Element[] = [];
  let text = "";

  for (const node of targets) {
    text += node.data;
    // 纯空白且不在 <pre> 内的节点不包裹：包了会渲染成一截空白色块，很难看。
    // <pre> 里的空白是有语义的（缩进/换行），必须一并高亮，否则代码块的高亮会断成一节一节。
    if (node.data.trim() === "" && !isInsidePre(node)) continue;

    const span = doc.createElementNS(XHTML_NS, "span");
    span.setAttribute("class", className);
    span.setAttribute("data-hl", opts.groupId);
    if (spans.length === 0) span.setAttribute("id", anchorId);

    node.parentNode?.replaceChild(span, node);
    span.appendChild(node);
    spans.push(span);
  }

  if (spans.length === 0) {
    throw new Error("选区内没有可高亮的内容（可能只选中了空白）");
  }

  return { spans, anchorId, text };
}

/**
 * 移除某一组高亮，把被包裹的文本还原回原位。
 *
 * 组身份的识别口径与 store.ts 的重建保持一致：`data-hl` 优先，
 * EPUB 2 的可逆 class token 兜底。否则「索引读得出、却删不掉」。
 *
 * @returns 移除的 span 数量
 */
export function removeHighlight(root: Element, groupId: string): number {
  const spans = collectElements(root, (el) => highlightGroupIdOf(el) === groupId);
  for (const span of spans) {
    const parent = span.parentNode;
    if (!parent) continue;
    while (span.firstChild) parent.insertBefore(span.firstChild, span);
    parent.removeChild(span);
  }
  // 切分留下的相邻文本节点合并回去，避免反复划-删之后 DOM 里堆积碎片
  normalizeTextNodes(root);
  return spans.length;
}

/**
 * 改写某一组高亮的颜色。
 *
 * 一组可能被切成多个 span（跨元素选区），**每一个都要改**——漏掉一个，
 * 那一截就会显示成另一种颜色，而 store 重建时会因为组内颜色不一致报 warning。
 *
 * 只动颜色 token：`nt-hl` 本身、EPUB 2 的 `nt-hl-group-…` 组 id、以及书里
 * 原有的任何 class 都原样保留。
 *
 * `color` 传 `null` 表示**抹掉颜色 token**，回到「没有显式颜色」的状态。
 * 这不是给 UI 用的（显式选默认色应当写下 `amber` token），而是给**回滚**用的：
 * 写盘被拒时必须把 DOM 精确还原到改动前，包括「本来就没有 token」这一种。
 *
 * @returns 改动的 span 数量；0 表示没找到这一组
 */
export function setHighlightColor(
  root: Element,
  groupId: string,
  color: HlColor | null,
): number {
  const spans = collectElements(root, (el) => highlightGroupIdOf(el) === groupId);
  for (const span of spans) {
    const classes = (span.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
    const kept = classes.filter((name) => !isHlColorClass(name));
    if (color) kept.push(hlColorClass(color));
    span.setAttribute("class", kept.join(" "));
  }
  return spans.length;
}

/**
 * 读出某一组高亮当前的颜色；没有显式颜色时返回 null。
 *
 * 以**第一个** span 为准——组内理应一致，不一致是 XHTML 被外部工具改坏的信号，
 * 那个由 store 的重建流程报 warning，这里不重复判断。
 */
export function highlightColorOf(root: Element, groupId: string): HlColor | null {
  for (const el of collectElements(root, (e) => highlightGroupIdOf(e) === groupId)) {
    return hlColorFromClasses((el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean));
  }
  return null;
}

/**
 * 把「正文第 N 个字符」换算成 {@link TextPos}。
 *
 * 测试用它描述选区（「从第 120 字到第 156 字」），
 * 从 index.json 恢复高亮时也用得上。
 */
export function resolveOffset(root: Element, charOffset: number): TextPos {
  let remaining = charOffset;
  for (const node of allTextNodes(root)) {
    if (remaining <= node.data.length) {
      return { node, offset: remaining };
    }
    remaining -= node.data.length;
  }
  throw new RangeError(`字符偏移 ${charOffset} 超出正文长度`);
}

/** 收集 root 子树下全部文本节点，按文档序 */
export function allTextNodes(root: Node): Text[] {
  const out: Text[] = [];
  walk(root, (n) => {
    if (n.nodeType === TEXT_NODE) out.push(n as Text);
  });
  return out;
}

// ---------------------------------------------------------------------------
// 内部实现
// ---------------------------------------------------------------------------

function orderPositions(root: Element, a: TextPos, b: TextPos): [TextPos, TextPos] {
  const nodes = allTextNodes(root);
  const ia = nodes.indexOf(a.node);
  const ib = nodes.indexOf(b.node);
  if (ia < 0 || ib < 0) throw new Error("端点不在给定的子树内");
  if (ia > ib || (ia === ib && a.offset > b.offset)) return [b, a];
  return [a, b];
}

/**
 * 选区里任何一处已有的嵌套层数，加上这一层之后不得超过上限。
 *
 * 只读不写——调用它时 DOM 还没被切分，失败必须让文档保持原样。
 */
function assertDepthWithinLimit(root: Element, s: TextPos, e: TextPos): void {
  for (const node of collectBetween(root, s.node, e.node)) {
    if (highlightDepthOf(node) + 1 > MAX_HIGHLIGHT_DEPTH) {
      throw new OverlapError(
        `这里的重点已经叠了 ${MAX_HIGHLIGHT_DEPTH} 层，再叠就看不清了`,
      );
    }
  }
}

/** 文本节点头上压着几层高亮 */
function highlightDepthOf(node: Node): number {
  let depth = 0;
  let cur: Node | null = node.parentNode;
  while (cur && cur.nodeType === ELEMENT_NODE) {
    const cls = (cur as Element).getAttribute?.("class");
    if (cls && cls.split(/\s+/).includes(MARK.HL_CLASS)) depth++;
    cur = cur.parentNode;
  }
  return depth;
}

function collectBetween(root: Element, startNode: Text, endNode: Text): Text[] {
  const nodes = allTextNodes(root);
  const si = nodes.indexOf(startNode);
  const ei = nodes.indexOf(endNode);
  if (si < 0 || ei < 0) throw new Error("节点不在给定的子树内");
  return nodes.slice(si, ei + 1);
}

/**
 * 把文本节点在 offset 处切成两个，返回后半部分。
 *
 * 优先用原生 splitText；@xmldom/xmldom 老版本上没有时退回手工实现，
 * 保证同一份代码在 Node 与浏览器里行为一致。
 */
function splitTextNode(node: Text, offset: number): Text {
  if (typeof node.splitText === "function") {
    return node.splitText(offset);
  }
  const doc = node.ownerDocument;
  if (!doc) throw new Error("文本节点不属于任何文档");
  const tail = doc.createTextNode(node.data.slice(offset));
  node.data = node.data.slice(0, offset);
  node.parentNode?.insertBefore(tail, node.nextSibling);
  return tail;
}

function previousTextNode(root: Element, node: Text): Text | null {
  const nodes = allTextNodes(root);
  const i = nodes.indexOf(node);
  return i > 0 ? nodes[i - 1]! : null;
}

function nextTextNode(root: Element, node: Text): Text | null {
  const nodes = allTextNodes(root);
  const i = nodes.indexOf(node);
  return i >= 0 && i < nodes.length - 1 ? nodes[i + 1]! : null;
}

function isInsidePre(node: Node): boolean {
  return hasAncestor(node, (el) => el.nodeName.toLowerCase() === "pre");
}

/**
 * 读出元素所属的高亮组 id。
 *
 * `data-hl` 是工作副本格式；EPUB 2 不允许自定义属性，导出物把组 id 编成
 * 可逆的 class token，因此这里必须两者都认——与 store.ts 的 highlightGroupId 同口径。
 */
function highlightGroupIdOf(el: Element): string | null {
  const dataGroupId = el.getAttribute?.("data-hl");
  if (dataGroupId) return dataGroupId;
  const cls = el.getAttribute?.("class");
  return cls ? groupIdFromEpub2Classes(cls.split(/\s+/)) : null;
}

function hasAncestor(node: Node, pred: (el: Element) => boolean): boolean {
  let cur: Node | null = node.parentNode;
  while (cur && cur.nodeType === ELEMENT_NODE) {
    if (pred(cur as Element)) return true;
    cur = cur.parentNode;
  }
  return false;
}

function collectElements(root: Node, pred: (el: Element) => boolean): Element[] {
  const out: Element[] = [];
  walk(root, (n) => {
    if (n.nodeType === ELEMENT_NODE && pred(n as Element)) out.push(n as Element);
  });
  return out;
}

/** 深度优先遍历。访问前先给子节点拍快照，允许 visit 内改动 DOM */
function walk(node: Node | null, visit: (n: Node) => void): void {
  if (!node) return;
  const children = Array.from(node.childNodes ?? []);
  visit(node);
  for (const child of children) walk(child, visit);
}

/** 合并相邻文本节点、删除空文本节点（等价于 Node.normalize()，xmldom 上不可靠故自实现） */
function normalizeTextNodes(root: Node): void {
  const elements = [root, ...collectElements(root, () => true)];
  for (const el of elements) {
    let child = el.firstChild;
    while (child) {
      const next: ChildNode | null = child.nextSibling;
      if (child.nodeType === TEXT_NODE) {
        const t = child as Text;
        if (t.data === "") {
          el.removeChild(t);
        } else if (next && next.nodeType === TEXT_NODE) {
          t.data += (next as Text).data;
          el.removeChild(next);
          continue; // 继续尝试合并后一个
        }
      }
      child = next;
    }
  }
}
