/**
 * 跨书检索标注。
 *
 * ## 检索面为什么只有标注，没有正文
 *
 * DESIGN.md §1 把「全文检索」列为非目标，所以这里搜的是**用户自己划的重点和
 * 写的批注**，不是书里的每一个字。这不只是遵守约定——两者的成本差一个量级：
 * 标注全在 `index.json` 里（实测一本几 KB），正文要把每章 XHTML 都拆开
 * （实测两本书 377 章 / 19.5 MB，还随书量线性涨）。真要做全库全文，得先有
 * 持久化倒排索引，那是另一个里程碑。
 *
 * ## 为什么不缓存
 *
 * 每次查询重新读 `index.json`。这与 `listShelf` 的既有取舍一致（见那边关于
 * 「书多到卡顿时再考虑轻量 manifest」的注释）——缓存失效是 bug 温床，而当前
 * 规模下重读的成本可以忽略。连续输入由渲染侧防抖兜住。
 *
 * ## 为什么用 includes 而不是正则
 *
 * 中文没有词边界，子串匹配本来就是对的口径。顺带的好处是**用户输入永远不会
 * 被编译成正则**——搜 `.*` 就是搜这两个字符，不会变成通配，也没有 ReDoS 面。
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import {
  DEFAULT_HL_COLOR,
  isHlColor,
  type HlColor,
} from "../epub/marks.js";
import type { Annotation, TextPositionSelector, TextQuoteSelector } from "../annotate/store.js";

export interface AnnotationHit {
  bookId: string;
  bookTitle: string;
  bookCreator: string;
  /** 原样带出，供渲染进程直接喂给现有的 jumpTo */
  annotation: Annotation;
  /** 命中在引文还是批注上——结果列表要标出来 */
  field: "quote" | "note";
}

export interface SearchAnnotationsOptions {
  query: string;
  /** 空或省略 = 不按颜色筛 */
  colors?: readonly HlColor[];
  /** 返回上限。超出部分不返回，但 total 仍是真实总数 */
  limit: number;
}

export interface SearchAnnotationsResult {
  hits: AnnotationHit[];
  /** 实际命中总数，可能大于 `hits.length` */
  total: number;
  /** ⚠ 截断必须说出来。静默上限会让人以为「就这么多」 */
  truncated: boolean;
}

interface SearchIndexShape {
  book?: { title?: string; creator?: string };
  annotations?: unknown[];
}

export async function searchAnnotations(
  libraryDir: string,
  options: SearchAnnotationsOptions,
): Promise<SearchAnnotationsResult> {
  const needle = normalize(options.query);
  if (needle === "") return { hits: [], total: 0, truncated: false };

  const colorFilter = options.colors && options.colors.length > 0
    ? new Set<HlColor>(options.colors)
    : null;
  const limit = Math.max(0, options.limit);

  const hits: AnnotationHit[] = [];
  let total = 0;

  const entries = await fs.readdir(libraryDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    let raw: SearchIndexShape;
    try {
      const file = path.join(libraryDir, entry.name, "index.json");
      raw = JSON.parse(await fs.readFile(file, "utf8")) as SearchIndexShape;
    } catch {
      // 没有 index.json（`.import-*` / `.trash-*` 残骸），或这一本的索引坏了。
      // 跳过这一本就好——一本书的索引损坏不该让整个检索失败。
      continue;
    }
    if (!Array.isArray(raw.annotations)) continue;

    const bookTitle = raw.book?.title || entry.name;
    const bookCreator = raw.book?.creator ?? "";

    const matched: AnnotationHit[] = [];
    for (const candidate of raw.annotations) {
      const annotation = candidate as Annotation;
      if (!isUsableAnnotation(annotation)) continue;
      if (colorFilter && !colorFilter.has(colorOf(annotation))) continue;

      const field = matchField(annotation, needle);
      if (!field) continue;

      matched.push({ bookId: entry.name, bookTitle, bookCreator, annotation, field });
    }

    // 书内按标注在正文里的位置排，跨书按目录序——结果读起来就是「一本一本翻过去」
    matched.sort((a, b) => positionOf(a.annotation) - positionOf(b.annotation));
    total += matched.length;
    for (const hit of matched) {
      if (hits.length < limit) hits.push(hit);
    }
  }

  return { hits, total, truncated: total > hits.length };
}

// ---------------------------------------------------------------------------

/**
 * 归一化：NFKC + 小写。
 *
 * ⚠ 是 **NFKC**，不是项目里其它地方用的 NFC。两者的差别正好是检索需要的那部分：
 * NFC 只做规范等价（组合字符的合并），**不折叠全角半角**；NFKC 做兼容等价，
 * 会把「ＶＯＬＡＴＩＬＥ」折成「VOLATILE」、「ﬁ」折成「fi」。中文输入法随手
 * 打出全角字母是常事，用 NFC 就会「明明看着一样却搜不到」。
 *
 * 存储与路径那边继续用 NFC 是对的——NFKC 有损（`㍿` → `株式会社`、`²` → `2`），
 * 拿去当文件名或内容指纹会把不同的东西判成相同。**只有匹配这一步该用它。**
 */
function normalize(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase().trim();
}

/**
 * 命中判定。
 *
 * ⚠ **只看引文与批注，不看 prefix / suffix**。那两个是上下文，不是用户标注的
 * 内容；拿它们匹配会让人搜到自己根本没标过的段落，结果列表会变得没法信任。
 *
 * 引文优先：同时命中时标成 quote，因为引文是这条标注的主体。
 */
function matchField(annotation: Annotation, needle: string): "quote" | "note" | null {
  const quote = quoteOf(annotation);
  if (quote && normalize(quote).includes(needle)) return "quote";

  const note = annotation.body?.value;
  if (note && normalize(note).includes(needle)) return "note";

  return null;
}

function quoteOf(annotation: Annotation): string {
  const selector = annotation.target?.selector?.find(
    (s): s is TextQuoteSelector => s?.type === "TextQuoteSelector",
  );
  return selector?.exact ?? "";
}

function positionOf(annotation: Annotation): number {
  const selector = annotation.target?.selector?.find(
    (s): s is TextPositionSelector => s?.type === "TextPositionSelector",
  );
  return selector?.start ?? 0;
}

/** 没有颜色 token 的老标注按默认色归类，与显示口径一致 */
function colorOf(annotation: Annotation): HlColor {
  return isHlColor(annotation.color) ? annotation.color : DEFAULT_HL_COLOR;
}

/**
 * index.json 是持久化格式，可能来自更新的版本、也可能被外部改过。
 * 结构不对的条目直接跳过，而不是让整次检索崩掉。
 */
function isUsableAnnotation(value: unknown): value is Annotation {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<Annotation>;
  return (
    typeof record.id === "string" &&
    typeof record.anchorId === "string" &&
    typeof record.chapter === "string" &&
    Array.isArray(record.target?.selector)
  );
}
