/**
 * 注入标记的常量定义。
 *
 * 单独成文件是有原因的：`highlight.ts` / `note.ts` 需要在**浏览器渲染进程**里
 * 直接操作 iframe 的真实 DOM（所见即所得），不能牵连 `@xmldom/xmldom` 这类 Node 依赖。
 * 常量抽到这里之后，那两个模块就是零依赖的纯 DOM 代码，Node 与浏览器共用同一份。
 */

export const MARK = {
  /** 高亮包裹层：unwrap 后应还原原文 */
  HL_CLASS: "nt-hl",
  /** 批注引用符：新增节点，剥离时整体删除 */
  REF_CLASS: "nt-ref",
  /** 批注本体：新增节点，剥离时整体删除 */
  NOTE_CLASS: "nt-note",
} as const;

/**
 * EPUB 2 不允许自定义的 `data-hl` 属性，因此导出时把高亮组 id 存进 class。
 *
 * 后缀由 Unicode code point 的十六进制表示组成，只使用 ASCII 字母、数字和连字符，
 * 可以直接作为 XHTML 1.1 的 NMTOKEN；固定前缀也避免与书中原有 class 混淆。
 */
export const EPUB2_GROUP_CLASS_PREFIX = "nt-hl-group-";

/** 把非空高亮组 id 编成 EPUB 2 可携带、可逆的 class token。 */
export function epub2GroupClassToken(groupId: string): string {
  if (groupId.length === 0) throw new Error("高亮组 id 不能为空");
  const encoded = Array.from(groupId, (char) => char.codePointAt(0)!.toString(16)).join("-");
  return `${EPUB2_GROUP_CLASS_PREFIX}${encoded}`;
}

/** 从 class 列表中恢复 EPUB 2 高亮组 id；没有合法 token 时返回 null。 */
export function groupIdFromEpub2Classes(classes: readonly string[]): string | null {
  for (const className of classes) {
    if (!className.startsWith(EPUB2_GROUP_CLASS_PREFIX)) continue;

    const encoded = className.slice(EPUB2_GROUP_CLASS_PREFIX.length);
    if (!/^[0-9a-f]+(?:-[0-9a-f]+)*$/i.test(encoded)) continue;

    let groupId = "";
    try {
      for (const part of encoded.split("-")) {
        const codePoint = Number.parseInt(part, 16);
        if (codePoint > 0x10ffff) throw new RangeError("invalid Unicode code point");
        groupId += String.fromCodePoint(codePoint);
      }
    } catch {
      continue;
    }
    return groupId;
  }
  return null;
}

/**
 * 高亮颜色分级。
 *
 * ## 为什么是 class，不是 `data-*`
 *
 * 与高亮组 id 同样的理由：EPUB 2 不允许自定义属性。用 class 承载，颜色就能
 * 原样进导出物，EPUB 2 / EPUB 3 两条路都不用特殊处理。
 *
 * ## 为什么是闭集
 *
 * 只认这几个已知色名，其余 `nt-hl-*` 一律**当作不是颜色**。这样出版商书里
 * 碰巧有个 `nt-hl-foo` 不会被误读成颜色，将来加色也不会被旧版本误解。
 *
 * ⚠ 匹配用**完整 class 名查表**，而不是「剥掉 `nt-hl-` 前缀再看剩下什么」。
 * 后者会让 EPUB 2 的组 id token（`nt-hl-group-…`，同样以 `nt-hl-` 开头）
 * 落进颜色判定的射程里；查表则天然免疫。
 */
export const HL_COLORS = ["amber", "rose", "sky", "mint"] as const;

export type HlColor = (typeof HL_COLORS)[number];

/**
 * 默认色 = 一直以来的琥珀。
 *
 * ⚠ 默认色**不隐式落盘**：没有颜色 class 的高亮按默认色显示，但用户一旦
 * 显式选色（哪怕选的就是默认色）就必须写下 token。不写的话，「改回默认色」
 * 会让旧颜色从 index.json 里复活——`mergeAnnotationMetadata` 只在
 * `color === undefined` 时继承旧值，而「没有 token」正好就是 undefined。
 */
export const DEFAULT_HL_COLOR: HlColor = "amber";

const HL_COLOR_CLASS_PREFIX = "nt-hl-";

const COLOR_BY_CLASS: ReadonlyMap<string, HlColor> = new Map(
  HL_COLORS.map((color) => [`${HL_COLOR_CLASS_PREFIX}${color}`, color]),
);

/** 色名 → class token */
export function hlColorClass(color: HlColor): string {
  return `${HL_COLOR_CLASS_PREFIX}${color}`;
}

/** 这个 class 是不是某个已知颜色的 token */
export function isHlColorClass(className: string): boolean {
  return COLOR_BY_CLASS.has(className);
}

/** 字符串是不是合法色名（runtime validation 用，wire 上的 color 不可信） */
export function isHlColor(value: unknown): value is HlColor {
  return typeof value === "string" && (HL_COLORS as readonly string[]).includes(value);
}

/**
 * 从 class 列表里取出颜色；没有已知颜色时返回 null。
 *
 * null 的含义是「这处高亮没有显式颜色」，**不是错误**——老高亮、以及从未
 * 选过色的高亮都长这样，按 {@link DEFAULT_HL_COLOR} 显示即可。
 */
export function hlColorFromClasses(classes: readonly string[]): HlColor | null {
  for (const className of classes) {
    const color = COLOR_BY_CLASS.get(className);
    if (color) return color;
  }
  return null;
}

/**
 * 显示层装饰的 class 前缀。
 *
 * 语法高亮、缩进压缩这类**纯视觉**处理会往 DOM 里加 span，但**一个字符都不改**。
 * 它们只活在渲染进程，写盘前必须先「卸妆」——书里永远是原始内容。
 *
 * 前缀统一，卸妆时一把 unwrap 干净，不会漏。
 */
export const DECOR_PREFIX = "nt-d-";

/**
 * 打在 `<pre>` 上的装饰标记前缀（`nt-code`、`nt-code-java`、`nt-code-plain`…）。
 *
 * ⚠ 这里刻意用**前缀匹配**而不是枚举列表。
 * 最初写成 `["nt-code", "nt-code-java", "nt-code-shell", "nt-code-output"]`，
 * 结果漏了 `nt-code-plain`——卸妆卸不干净，装饰泄漏进了写盘内容。
 * 只要 kind 多一种就得记着同步列表，这种依赖记性的设计迟早出事。
 */
export const DECOR_CODE_PREFIX = "nt-code";

/** EPUB 3 语义标注命名空间，`epub:type` 属性依赖它 */
export const EPUB_OPS_NS = "http://www.idpf.org/2007/ops";

export const XHTML_NS = "http://www.w3.org/1999/xhtml";
export const XMLNS_NS = "http://www.w3.org/2000/xmlns/";

export const ELEMENT_NODE = 1;
export const TEXT_NODE = 3;
export const CDATA_NODE = 4;

/**
 * 阅读器样式的所有权标记。
 *
 * 判定归属只认这个属性，**不认 id**——id 是书里任何人都可能用的字符串，
 * 属性标记才是我们自己盖的章。出版商自带一个 id 恰好叫 `nt-reader-style`
 * 的 style 必须原样保留，这条有对抗性测试锁着。
 */
export const READER_STYLE_MARKER = "data-nt-transient";
export const READER_STYLE_MARKER_VALUE = "reader-style";
export const READER_STYLE_ID = "nt-reader-style";

/**
 * 历史泄漏的阅读器 CSS 特征。
 *
 * ## 这是在补一个已经造成数据污染的 bug
 *
 * 旧版 `injectStyle` 注入时**还没有所有权标记**，于是保存时没被剥掉，
 * 整段阅读器 CSS 被烧进了工作副本的章节 XHTML。后果有三层：
 *
 *   1. 新版 `injectStyle` 看见同名 id 就不再注入，该章永远卡在远古 CSS 上；
 *   2. 那段 CSS 会跟着导出进用户的 EPUB；
 *   3. 其中 `.nt-note { display: none }` 会让**用户自己写的批注在导出的书里隐形**，
 *      而导出用的 nt-notes.css 从没给 `.nt-note` 设过 display，层叠里没有竞争者。
 *
 * 判定要求命中至少两个 app 私有选择器：单独一个 `.nt-hl` 可能是出版商巧合，
 * 三个凑齐两个则几乎不可能误伤。这比只看 id 保守，也比逐字比对 CSS 文本耐用
 * （历史版本的 CSS 内容各不相同）。
 */
const LEAKED_STYLE_SIGNATURES = [`.${MARK.HL_CLASS}`, `.${MARK.REF_CLASS}`, `.${MARK.NOTE_CLASS}`];

/** 这段 CSS 文本是否像历史泄漏的阅读器样式 */
export function looksLikeLeakedReaderCss(css: string): boolean {
  let hits = 0;
  for (const signature of LEAKED_STYLE_SIGNATURES) {
    if (css.includes(signature)) hits++;
  }
  return hits >= 2;
}
