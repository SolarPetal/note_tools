/**
 * 排版策略判定，**与语言正交**。
 *
 * 这是拆分 `BlockKind` 的关键一半：语言决定「怎么上色」，排版决定「怎么放得下」。
 * 两者绑死时，「语言是 SQL、但这段是结果集表格所以要保列」这种组合根本表达不了。
 */

import type { LayoutKind } from "./types.js";

/**
 * 列对齐检测。
 *
 * 判据是「多数行都被空白切成 4 列以上、且数字列占多数」——vmstat / jstat / SHOW
 * STATUS 这类输出的共同形状。用闭区间 `>= 0.5`：表头通常占 1~2 行，数据行只有
 * 2 行时正好是 50/50，判成折行会把列换掉。
 */
export function looksColumnAligned(lines: readonly string[]): boolean {
  if (lines.length === 0) return false;

  const numeric = lines.filter((line) => {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) return false;
    return cols.filter((c) => /^[\d.,%-]+$/.test(c)).length / cols.length > 0.5;
  }).length;

  return numeric / lines.length >= 0.5;
}

/**
 * 终端会话（提示符 + 输出）与列对齐表格都要保列；其余一律折行。
 *
 * 折行是默认值，因为它**绝不会出横向滚动条**。只有在「列对齐本身就是内容」时
 * 才付出保列的代价，再用字号自适应把长行装下。
 */
export function detectLayout(lines: readonly string[], languageId: string): LayoutKind {
  if (languageId === "shell") return "columns";
  return looksColumnAligned(lines) ? "columns" : "wrap";
}

export function maxLineLength(text: string): number {
  let max = 0;
  for (const line of text.split("\n")) {
    if (line.length > max) max = line.length;
  }
  return max;
}

/** 字号档位。只列这几档，因为 CSS 侧必须逐档写出对应规则 */
export const COLUMN_BUCKETS = [100, 120, 140, 160] as const;

/**
 * 返回能装下 n 列的最小档位；80 列以内默认字号就够，返回 null。
 *
 * 超过最大档位时返回最小字号那一档——此时 `overflow-x: auto` 作为兜底仍在，
 * 极端长行还是会出现块内滚动条，但那已经是「书本身有一行 160+ 字符」的问题了。
 */
export function columnBucket(n: number): number | null {
  if (n <= 80) return null;
  for (const bucket of COLUMN_BUCKETS) {
    if (n <= bucket) return bucket;
  }
  return COLUMN_BUCKETS[COLUMN_BUCKETS.length - 1]!;
}
