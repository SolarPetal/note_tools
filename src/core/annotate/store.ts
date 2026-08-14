/**
 * 标注存储（index.json）。
 *
 * ## 定位：这是索引，不是真相
 *
 * 真相源是工作副本里的 XHTML——高亮就烧在那儿。本文件是**冗余**，用途有三：
 *   1. 列出全书重点时不必解析几十个 XHTML
 *   2. 支持撤销、改色、编辑批注
 *   3. XHTML 万一写坏，靠 {@link rebuildFromWorkspace} 重建（后悔药）
 *
 * **冲突时以 XHTML 为准。**
 *
 * ## 为什么用 W3C Web Annotation 的字段名
 *
 * 成本几乎为零（就是字段叫什么的事），收益是将来想导进
 * Obsidian / Zotero / Readwise，写个 adapter 就行，不用重构数据层。
 * 反过来先定一套私有格式，走到要互通那一步就晚了。
 *
 * 多存一个 `TextQuoteSelector` 还有个额外好处：XHTML 被写坏时，
 * 靠引文（exact + prefix + suffix）还能把高亮重新定位回去。
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { parseOpf, spineHrefs, resolveHref } from "../epub/opf.js";
import { parseXhtml, MARK } from "../epub/integrity.js";
import { groupIdFromEpub2Classes, hlColorFromClasses, type HlColor } from "../epub/marks.js";
import { toWorkspacePath } from "../epub/paths.js";
import type { BookFingerprint } from "../book/fingerprint.js";

export const STORE_VERSION = 1 as const;

/** 引文锚点：跨引擎、跨版本都能模糊重定位。比位置锚点耐用得多 */
export interface TextQuoteSelector {
  type: "TextQuoteSelector";
  exact: string;
  prefix?: string;
  suffix?: string;
}

/** 位置锚点：相对**剥离标记后**的章节正文的字符区间 */
export interface TextPositionSelector {
  type: "TextPositionSelector";
  start: number;
  end: number;
}

export type Selector = TextQuoteSelector | TextPositionSelector;

export interface Annotation {
  /** 高亮组 id，来自 XHTML 的 data-hl 或 EPUB 2 导出中的可逆 class token */
  id: string;
  /** XHTML 里第一个 span 的 id，跳转锚点 */
  anchorId: string;
  /** 章节 href，相对 OPF 所在目录 */
  chapter: string;
  target: {
    source: string;
    selector: Selector[];
  };
  /** 批注正文。没写批注时为 undefined */
  body?: {
    type: "TextualBody";
    value: string;
    format: "text/plain";
  };
  /**
   * 高亮颜色。真相在 XHTML 的 class 上，这里只是镜像——重建时由
   * {@link extractAnnotations} 从 `nt-hl-<色名>` 读出。
   *
   * ⚠ 类型刻意是宽松的 `string` 而不是 `HlColor`：index.json 是持久化格式，
   * 可能来自更新的版本或被外部改过。**使用前必须用 `isHlColor` 校验**，
   * 尤其是要把它拼进 class 名的地方。
   */
  color?: string;
  created: string;
  modified?: string;
}

export interface AnnotationStore {
  version: typeof STORE_VERSION;
  book: BookFingerprint;
  annotations: Annotation[];
  updatedAt: string;
}

/** 引文上下文取多长。太短容易撞车，太长在改动面前更脆 */
const CONTEXT_LEN = 48;

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

// ---------------------------------------------------------------------------
// 读写
// ---------------------------------------------------------------------------

export async function loadStore(file: string): Promise<AnnotationStore | null> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }

  const parsed = JSON.parse(raw) as AnnotationStore;
  if (parsed.version !== STORE_VERSION) {
    throw new Error(`index.json 版本不兼容：期望 ${STORE_VERSION}，实际 ${parsed.version}`);
  }
  return parsed;
}

export async function saveStore(
  file: string,
  store: AnnotationStore,
  now: () => Date = () => new Date(),
): Promise<void> {
  const payload: AnnotationStore = { ...store, updatedAt: now().toISOString() };
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });

  // 唯一 candidate + fsync + rename：并发/失败时既不互相踩固定 `.tmp`，
  // 也不会留下半个 JSON。rename 失败时 finally 会把 candidate 收干净。
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(tmp, "wx");
    await handle.writeFile(JSON.stringify(payload, null, 2), "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmp, file);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

/**
 * XHTML 是真相，但 created/color/modified 这类显示元数据只存在索引里。
 * 重建时按「章节 + 高亮 id」匹配旧记录，只继承这些非定位字段；正文、锚点、
 * 引文与批注正文始终采用刚从 workspace 读出的结果。
 */
export function mergeAnnotationMetadata(
  rebuilt: Annotation[],
  previous: readonly Annotation[],
): Annotation[] {
  const oldByKey = new Map(previous.map((item) => [annotationKey(item), item]));
  return rebuilt.map((item) => {
    const old = oldByKey.get(annotationKey(item));
    if (!old) return item;

    const merged: Annotation = { ...item, created: old.created || item.created };
    if (item.color === undefined && old.color !== undefined) merged.color = old.color;
    if (item.modified === undefined && old.modified !== undefined) merged.modified = old.modified;
    return merged;
  });
}

/**
 * 从 workspace 重建并原子刷新 index.json。
 *
 * 每次打开书都走这条路径，可以自动修复进程在「章节 rename 完成、索引 rename
 * 尚未完成」的 crash window；同书调用方仍须用 book mutex 串行化。
 */
export async function refreshStoreFromWorkspace(
  root: string,
  opfPath: string,
  file: string,
  book: BookFingerprint,
  now: () => Date = () => new Date(),
): Promise<RebuildResult> {
  const previous = await loadStore(file).catch(() => null);
  const rebuilt = await rebuildFromWorkspace(root, opfPath, now);
  const annotations = mergeAnnotationMetadata(
    rebuilt.annotations,
    previous?.annotations ?? [],
  );
  await saveStore(
    file,
    {
      version: STORE_VERSION,
      book,
      annotations,
      updatedAt: "",
    },
    now,
  );
  return { annotations, warnings: rebuilt.warnings };
}

export function newAnnotationId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 12);
}

// ---------------------------------------------------------------------------
// 从工作副本重建（后悔药）
// ---------------------------------------------------------------------------

export interface RebuildResult {
  annotations: Annotation[];
  /** 结构异常但已尽力恢复的记录，交给上层提示用户 */
  warnings: string[];
}

/**
 * 扫描工作副本的全部内容文档，把 XHTML 里的高亮与批注反向还原成 annotation 列表。
 *
 * 这是「XHTML 是真相」这条设计的兑现——index.json 丢了、写坏了、或者是别的
 * 工具改过书，都能从书本身重新长出索引。
 */
export async function rebuildFromWorkspace(
  root: string,
  opfPath: string,
  now: () => Date = () => new Date(),
): Promise<RebuildResult> {
  const opf = parseOpf(await fs.readFile(toWorkspacePath(root, opfPath), "utf8"));
  const annotations: Annotation[] = [];
  const warnings: string[] = [];
  const timestamp = now().toISOString();

  for (const href of spineHrefs(opf)) {
    const abs = toWorkspacePath(root, resolveHref(opfPath, href));
    let xhtml: string;
    try {
      xhtml = await fs.readFile(abs, "utf8");
    } catch (err) {
      if (!isMissingFileError(err)) throw err;
      continue; // spine 指向不存在的文件是书本身的问题，指纹那边已经记了
    }
    if (!xhtml.includes(MARK.HL_CLASS)) continue; // 快速跳过没标注的章节

    try {
      const found = extractAnnotations(xhtml, href, timestamp);
      annotations.push(...found.annotations);
      warnings.push(...found.warnings.map((w) => `${href}: ${w}`));
    } catch (err) {
      warnings.push(`${href}: 解析失败，该章标注未能恢复（${(err as Error).message}）`);
    }
  }

  return { annotations, warnings };
}

function isMissingFileError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function annotationKey(annotation: Annotation): string {
  return `${annotation.chapter}\0${annotation.id}`;
}

/**
 * 从单个 XHTML 里抽出全部标注。
 *
 * 位置的算法：遍历正文文本节点，**跳过注入内容**（`a.nt-ref` / `aside.nt-note`）
 * 累计偏移量——这样算出的 start/end 直接对应「剥离标记后的原文」，
 * 与 {@link TextPositionSelector} 的定义一致。
 */
export function extractAnnotations(
  xhtml: string,
  chapterHref: string,
  timestamp: string,
): RebuildResult {
  const doc = parseXhtml(xhtml);
  const body = (doc.getElementsByTagName("body")[0] ?? doc.documentElement) as unknown as Element;
  const warnings: string[] = [];

  /** groupId → 累计信息 */
  const groups = new Map<string, { start: number; end: number; text: string; anchorId?: string }>();
  /** groupId → 该组每个 span 各自的颜色。收齐才能发现组内不一致 */
  const colors = new Map<string, (HlColor | null)[]>();
  const notes = new Map<string, string>();
  let plain = ""; // 剥离标记后的正文，用来切 prefix/suffix

  const visit = (node: Node): void => {
    if (node.nodeType === TEXT_NODE) {
      const data = (node as Text).data;
      // 嵌套时一个文本节点可能同时属于多组，每一组都要累计——
      // 只算最内层会让外层区间凭空缩短
      for (const groupId of enclosingGroups(node)) {
        const g = groups.get(groupId);
        if (g) {
          g.end = plain.length + data.length;
          g.text += data;
        } else {
          groups.set(groupId, { start: plain.length, end: plain.length + data.length, text: data });
        }
      }
      plain += data;
      return;
    }

    if (node.nodeType !== ELEMENT_NODE) return;
    const el = node as Element;
    const cls = classList(el);

    // 注入内容不计入正文偏移
    if (cls.includes(MARK.REF_CLASS)) return;
    if (cls.includes(MARK.NOTE_CLASS)) {
      const id = el.getAttribute("id") ?? "";
      const gid = id.startsWith("note-") ? id.slice(5) : null;
      if (gid) notes.set(gid, (el.textContent ?? "").trim());
      else warnings.push(`批注块缺少可识别的 id（"${id}"），批注内容已丢失`);
      return;
    }

    if (cls.includes(MARK.HL_CLASS)) {
      const gid = highlightGroupId(el, cls);
      const anchor = el.getAttribute("id");
      if (!gid) {
        warnings.push("发现没有 data-hl 或 EPUB 2 分组 class 的高亮，无法归组");
      } else {
        // 逐 span 记颜色。跨元素选区会切出多个 span，它们理应同色；
        // 不同色说明 XHTML 被外部工具改过，下面归并时会报 warning。
        const seen = colors.get(gid);
        const color = hlColorFromClasses(cls);
        if (seen) seen.push(color);
        else colors.set(gid, [color]);

        if (anchor) {
          const g = groups.get(gid);
          if (g) g.anchorId = anchor;
          else groups.set(gid, { start: plain.length, end: plain.length, text: "", anchorId: anchor });
        }
      }
    }

    for (const child of Array.from(el.childNodes ?? [])) visit(child);
  };

  for (const child of Array.from(body.childNodes ?? [])) visit(child);

  const annotations: Annotation[] = [];
  for (const [id, g] of groups) {
    if (g.text === "") {
      warnings.push(`高亮组 ${id} 没有文本内容，已跳过`);
      continue;
    }
    const note = notes.get(id);

    // 颜色以第一个 span 为准。null = 这处高亮没有显式颜色（老高亮 / 从未选过色），
    // 此时 color 字段留空，由 mergeAnnotationMetadata 决定是否继承旧索引里的值。
    const seenColors = colors.get(id) ?? [];
    const color = seenColors[0] ?? null;
    if (seenColors.some((c) => c !== color)) {
      warnings.push(`高亮组 ${id} 的各段颜色不一致，已按第一段归并`);
    }

    // exact 从原文区间直接切，而不是拼接各 span 的文本。
    // 因为 applyHighlight 会跳过纯空白节点（不包 span），拼接会漏掉高亮中间的空白，
    // 导致 TextQuoteSelector 与 TextPositionSelector 口径不一致——W3C 语义要求两者指向同一段文本。
    const exact = plain.slice(g.start, g.end);
    annotations.push({
      id,
      anchorId: g.anchorId ?? `hl-${id}`,
      chapter: chapterHref,
      target: {
        source: chapterHref,
        selector: [
          {
            type: "TextQuoteSelector",
            exact,
            prefix: plain.slice(Math.max(0, g.start - CONTEXT_LEN), g.start),
            suffix: plain.slice(g.end, g.end + CONTEXT_LEN),
          },
          { type: "TextPositionSelector", start: g.start, end: g.end },
        ],
      },
      ...(note ? { body: { type: "TextualBody" as const, value: note, format: "text/plain" as const } } : {}),
      ...(color ? { color } : {}),
      created: timestamp,
    });
  }

  // 有批注块却找不到对应高亮 → 说明 XHTML 被改坏了，必须告诉用户
  for (const gid of notes.keys()) {
    if (!groups.has(gid)) warnings.push(`批注 note-${gid} 找不到对应的高亮，可能已被误删`);
  }

  annotations.sort((a, b) => positionOf(a) - positionOf(b));
  return { annotations, warnings };
}

// ---------------------------------------------------------------------------

function positionOf(a: Annotation): number {
  const pos = a.target.selector.find(
    (s): s is TextPositionSelector => s.type === "TextPositionSelector",
  );
  return pos?.start ?? 0;
}

function classList(el: Element): string[] {
  const raw = el.getAttribute?.("class");
  return raw ? raw.split(/\s+/) : [];
}

/** data-hl 是工作副本格式；EPUB 2 导出物用合法、可逆的 class token 兜底。 */
function highlightGroupId(el: Element, classes: readonly string[] = classList(el)): string | null {
  const dataGroupId = el.getAttribute("data-hl");
  return dataGroupId || groupIdFromEpub2Classes(classes);
}

/**
 * 找出文本节点所属的**全部**高亮组，由内向外。
 *
 * ⚠ 从前这里叫 `enclosingGroup`，向上找到第一个 `nt-hl` 祖先就返回——那是
 * 「不许重叠」时代的假设。支持重叠之后，高亮以**嵌套 span** 表示：
 *
 *   <span data-hl="A">前<span data-hl="B">交叠</span></span>
 *
 * 中间那段文本同时属于 A 和 B，只认最内层就会让外层的区间凭空缩短——正是
 * DESIGN.md §10 里说的「静默错位」。
 *
 * 不含嵌套的文档下，返回的数组长度恒为 1，与旧实现逐字等价。
 */
function enclosingGroups(node: Node): string[] {
  const found: string[] = [];
  let cur: Node | null = node.parentNode;
  while (cur && cur.nodeType === ELEMENT_NODE) {
    const el = cur as Element;
    const classes = classList(el);
    if (classes.includes(MARK.HL_CLASS)) {
      const gid = highlightGroupId(el, classes);
      // 同一组理论上不会在自己的祖先链里出现两次；真出现了也只算一次
      if (gid && !found.includes(gid)) found.push(gid);
    }
    cur = cur.parentNode;
  }
  return found;
}
