/**
 * 语言注册表。
 *
 * ## 打分制，不是分支短路
 *
 * 旧实现是一串 if：谁的分支写在前面谁赢。于是 vmstat 差点被 shell 抢走、一行折行
 * 泛型就能把整块 Java 拖进 shell。这里让每种语言各自打分，取最高者；低于阈值就
 * 走通用兜底——最坏结果是「只有串/数/注释有色」，绝不会**上错色**。
 *
 * 新增语言只需要在 LANGUAGES 里加一项，共享测试套餐会自动把全套验收加在它头上。
 */

import { detectLayout, maxLineLength } from "./layout.js";
import { tokenizeGeneric } from "./generic.js";
import { java } from "./languages/java.js";
import { javascript } from "./languages/javascript.js";
import { shell } from "./languages/shell.js";
import { sql } from "./languages/sql.js";
import type { LanguageSpec, LayoutKind, Token } from "./types.js";

export const LANGUAGES: readonly LanguageSpec[] = [java, javascript, sql, shell];

/** 通用兜底也当成一种「语言」，好让测试套餐一视同仁 */
export const GENERIC: LanguageSpec = {
  id: "generic",
  label: "通用",
  indent: false,
  detect: () => 0,
  tokenize: tokenizeGeneric,
};

/**
 * 低于这个置信度就不认领。
 *
 * 定在 0.45：单个语言至少要凑够两个关键字命中（0.5 起步）才够格，而伪代码那条
 * 0.3 的兜底分数进不来——它会落到通用着色，效果一样但不会声称「这是 Java」。
 */
export const MIN_CONFIDENCE = 0.45;

export interface CodeAnalysis {
  /** 识别出的语言 id；没认出来是 `"generic"` */
  readonly languageId: string;
  readonly confidence: number;
  readonly layout: LayoutKind;
  /** 最长行字符数，供字号自适应算档位 */
  readonly columns: number;
  /**
   * 要不要切词着色。
   *
   * 「列对齐 + 认不出语言」= 纯数据表格（vmstat / jstat / 结果集）。那些数字不是
   * 代码，逐个染成蓝色只是噪音。这种块只吃排版 CSS，DOM 一个字节不碰。
   */
  readonly shouldTokenize: boolean;
  readonly spec: LanguageSpec;
}

export function analyzeCode(text: string): CodeAnalysis {
  const lines = text.split("\n").filter((l) => l.trim() !== "");

  let best: LanguageSpec = GENERIC;
  let bestScore = 0;
  for (const spec of LANGUAGES) {
    const score = spec.detect(text, lines);
    if (score > bestScore) {
      bestScore = score;
      best = spec;
    }
  }

  const spec = bestScore >= MIN_CONFIDENCE ? best : GENERIC;
  const layout = detectLayout(lines, spec.id);
  return {
    languageId: spec.id,
    confidence: spec === GENERIC ? 0 : bestScore,
    layout,
    columns: maxLineLength(text),
    shouldTokenize: !(layout === "columns" && spec === GENERIC),
    spec,
  };
}

/** 按分析结果切 token */
export function tokenizeCode(text: string, analysis: CodeAnalysis): Token[] {
  return analysis.spec.tokenize(text);
}
