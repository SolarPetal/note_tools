/**
 * 共享扫描器原语。
 *
 * ## 为什么要有它
 *
 * 每个 tokenizer 都必须守住同一条铁律：**切完能一字不差拼回原文**。原来的写法把
 * `buf` / `flush()` / `push()` 的契约手抄一遍，每加一种语言就多一次抄错的机会。
 * 这里把契约做成结构性的：所有前进都必须经过 `emit` 或 `skip`，两者都按连续区间
 * 切片，于是拼回原文自动成立，不依赖谁记得住。
 */

import type { Token, TokenType } from "./types.js";

export class Scanner {
  readonly src: string;
  /** 当前位置 */
  i = 0;

  private readonly out: Token[] = [];
  private buf = "";

  constructor(src: string) {
    this.src = src;
  }

  get done(): boolean {
    return this.i >= this.src.length;
  }

  peek(offset = 0): string {
    return this.src[this.i + offset] ?? "";
  }

  /** 从当前位置起是否匹配这段文本 */
  startsWith(text: string): boolean {
    return this.src.startsWith(text, this.i);
  }

  /** 把 `[i, end)` 作为一个有类型的 token 推出，并前进到 end */
  emit(type: TokenType, end: number): void {
    const stop = clamp(end, this.i, this.src.length);
    if (stop === this.i) return;
    this.flush();
    this.out.push({ type, text: this.src.slice(this.i, stop) });
    this.i = stop;
  }

  /**
   * 把 `[i, end)` 当普通文本吃掉（默认一个字符），并前进。
   *
   * `end <= i` 时是 **no-op**，绝不「为了防死循环」偷偷前进一格——那一格不经过
   * buf 就被吞掉，token 流会少一个字符，用户的重点全部错位。推进的责任在调用方：
   * 每个 tokenizer 的主循环末尾都有一次无参 `skip()` 兜底，天然保证前进。
   * 真写出不前进的循环，测试会直接超时挂掉——那比静默毁数据好得多。
   */
  skip(end = this.i + 1): void {
    const stop = clamp(end, this.i, this.src.length);
    if (stop === this.i) return;
    this.buf += this.src.slice(this.i, stop);
    this.i = stop;
  }

  /** 收尾：吐出剩余普通文本并返回完整 token 流 */
  finish(): Token[] {
    this.flush();
    return this.out;
  }

  private flush(): void {
    if (this.buf) {
      this.out.push({ type: null, text: this.buf });
      this.buf = "";
    }
  }
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(value, high));
}

// ---------------------------------------------------------------------------
// 通用子扫描：返回结束位置，由调用方决定 emit 成什么类型
// ---------------------------------------------------------------------------

/** 行注释：吃到行尾，**不吃换行符**（留给行首状态机复位） */
export function endOfLineComment(src: string, from: number): number {
  const nl = src.indexOf("\n", from);
  return nl < 0 ? src.length : nl;
}

/** 块注释：未闭合时吃到结尾，不吞掉后文之外的东西 */
export function endOfBlockComment(src: string, from: number, close: string): number {
  const end = src.indexOf(close, from);
  return end < 0 ? src.length : end + close.length;
}

/**
 * 引号串。
 *
 * `escapes` 为 false 时反斜杠不转义（shell 单引号、SQL 反引号就是这样）。
 * 遇 `\n` 提前收手——未闭合的串绝不能吃掉后面整段代码，那会让半页变成绿色。
 */
export function endOfQuoted(
  src: string,
  from: number,
  quote: string,
  options: { escapes: boolean; multiline?: boolean } = { escapes: true },
): number {
  let j = from + 1;
  while (j < src.length) {
    const c = src[j]!;
    if (options.escapes && c === "\\") {
      j += 2;
      continue;
    }
    if (c === quote) return Math.min(j + 1, src.length);
    if (c === "\n" && options.multiline !== true) return j;
    j++;
  }
  return src.length;
}

/** 数字字面量。调用方需自行保证前一个字符不是标识符字符 */
export function endOfNumber(src: string, from: number): number {
  let j = from;
  while (j < src.length && /[\w.]/.test(src[j]!)) j++;
  return j;
}

/** 标识符 */
export function endOfIdentifier(src: string, from: number): number {
  let j = from;
  while (j < src.length && /[\w$]/.test(src[j]!)) j++;
  return j;
}

/** 行首连续空白（缩进）。返回 from 表示此处没有缩进 */
export function endOfIndent(src: string, from: number): number {
  let j = from;
  while (j < src.length && (src[j] === " " || src[j] === "\t")) j++;
  return j;
}

/** 数字不能紧接在标识符字符后面（否则会把 `foo2` 的 `2` 单独染色） */
export function isNumberStart(src: string, at: number): boolean {
  return /\d/.test(src[at] ?? "") && !/[\w$]/.test(src[at - 1] ?? "");
}
