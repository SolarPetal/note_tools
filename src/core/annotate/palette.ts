/**
 * 高亮配色表。
 *
 * ## 为什么单独成文件
 *
 * 同一套颜色要在**两处**变成 CSS：渲染进程注入书页的 READER_CSS，和导出时
 * 写进 EPUB 的 nt-notes.css。两处的规则形态并不相同（正文是记号笔式的渐变
 * 下划线，代码块是整块底色），但**色值必须是同一份**——分开维护迟早漂移，
 * 表现为「屏幕上是蓝的、导出的书里是黄的」。
 *
 * 色名 / class token 的定义在 `epub/marks.ts`；这里只管长什么样。
 *
 * ## 对比度
 *
 * 每个值都实测过（见各行注释），口径与 DESIGN.md §2.9 一致：
 * 文字 ≥4.5:1，纯装饰 ≥3:1。
 *
 * ⚠ `amber.border` 是**历史遗留值**，对白纸只有 2.38:1，低于装饰门槛。
 * 本次没有改动它——它决定了现有全部高亮的观感，调色是独立的一次视觉变更，
 * 不该夹带在颜色分级里悄悄做。新增的三色一律 ≥3:1。
 */

import type { HlColor } from "../epub/marks.js";

export interface HlPaletteEntry {
  /** 正文里的记号笔底色（渐变的下半截） */
  marker: string;
  /** 激活态：从右栏跳过来时加深一档 */
  active: string;
  /** 下边框，纯装饰 */
  border: string;
  /** 代码块里的整块底色——渐变下划线压在深色语法色上看不清 */
  block: string;
  /** 代码块高亮的描边 */
  ring: string;
  /**
   * 导出物里的整块填充色。
   *
   * ⚠ 刻意与 `marker` 分开，不是冗余：阅读器那份是只盖住文字下半截的记号笔
   * 渐变，导出物用的是**整段满铺**——同一个色值在两种覆盖率下观感差很多，
   * 满铺需要更淡一点才不至于糊住文字。amber 的值是导出物一直以来的原值。
   */
  fill: string;
  /**
   * 中文色名。
   *
   * ⚠ 这不是给设计看的，是给**屏幕阅读器**用的。颜色分级如果只靠颜色传递
   * 信息，色觉障碍用户就完全收不到；每个色点与右栏色条都要带上这个名字。
   */
  label: string;
}

/** 四色配色。键必须与 `HL_COLORS` 完全一致——类型系统会强制这一点 */
export const HL_PALETTE: Record<HlColor, HlPaletteEntry> = {
  // 现状色，一个像素都不动
  amber: {
    marker: "#ffe58f", // 黑字压在上面 16.08:1
    active: "#ffd666", // 14.36:1
    border: "#d4a017", // ⚠ 2.38:1，历史值，见文件头说明
    block: "#fff3bf", // 17.95:1
    ring: "#e8c65c",
    fill: "#ffe98a", // 导出物原值，17.27:1
    label: "琥珀",
  },
  rose: {
    marker: "#ffccd5", // 14.16:1
    active: "#ffadc0", // 11.44:1
    border: "#e05780", // 3.59:1
    block: "#ffe3e8", // 16.60:1
    ring: "#f0a0b5",
    fill: "#ffd6dd", // 15.91:1
    label: "粉红",
  },
  sky: {
    marker: "#bae0ff", // 14.49:1
    active: "#8ecdff", // 11.76:1
    border: "#4a90d9", // 3.34:1
    block: "#dcf0ff", // 17.12:1
    ring: "#7fbdf0",
    fill: "#c8e6ff", // 16.22:1
    label: "天蓝",
  },
  mint: {
    marker: "#b7ebc6", // 14.98:1
    active: "#8fdda6", // 12.46:1
    border: "#40a862", // 3.00:1
    block: "#dcf5e3", // 17.37:1
    ring: "#7cc98f",
    fill: "#c2eecf", // 16.42:1
    label: "薄荷",
  },
};
