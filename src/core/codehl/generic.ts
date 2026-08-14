/**
 * 通用兜底着色。
 *
 * 识别不出具体语言时用它——字符串 / 数字 / 注释这三件套几乎跨所有语言通用。
 * 换一本 Go、Python、Rust 的书，关键字虽然不上色，但至少不是一坨灰。
 *
 * ## 保守到什么程度
 *
 * 兜底最怕的是**上错色**，所以三种注释标记都加了额外条件：
 *
 *   - `//` 前一个字符不能是 `:` —— 否则 `http://example.com` 整行变灰
 *   - `#` 后面必须是空白或行尾 —— 否则 CSS 里的 `#fff` 变成注释
 *   - `--` 后面必须是空白 —— SQL 标准本来就要求 `-- `，也避开 `i--` 和 `--flag`
 *
 * 宁可少认几条注释，也不能把半页正文染灰。
 */

import type { Token } from "./types.js";
import {
  Scanner,
  endOfBlockComment,
  endOfIdentifier,
  endOfLineComment,
  endOfNumber,
  endOfQuoted,
  isNumberStart,
} from "./scanner.js";

export function tokenizeGeneric(src: string): Token[] {
  const s = new Scanner(src);

  while (!s.done) {
    const c = s.peek();

    // 块注释
    if (c === "/" && s.peek(1) === "*") {
      s.emit("cmt", endOfBlockComment(src, s.i + 2, "*/"));
      continue;
    }

    // 行注释：// —— 避开 URL 里的双斜杠
    if (c === "/" && s.peek(1) === "/" && s.src[s.i - 1] !== ":") {
      s.emit("cmt", endOfLineComment(src, s.i));
      continue;
    }

    // 行注释：# —— 后面必须是空白或行尾，避开 #fff 这类颜色值
    if (c === "#" && isCommentTail(s.peek(1))) {
      s.emit("cmt", endOfLineComment(src, s.i));
      continue;
    }

    // 行注释：-- —— 后面必须是空白，避开 i-- 与 --flag
    if (c === "-" && s.peek(1) === "-" && isCommentTail(s.peek(2))) {
      s.emit("cmt", endOfLineComment(src, s.i));
      continue;
    }

    // 字符串 / 字符
    if (c === '"' || c === "'" || c === "`") {
      s.emit("str", endOfQuoted(src, s.i, c, { escapes: c !== "`", multiline: c === "`" }));
      continue;
    }

    if (isNumberStart(src, s.i)) {
      s.emit("num", endOfNumber(src, s.i));
      continue;
    }

    // 标识符整段吃掉，避免其中的数字被单独染色
    if (/[A-Za-z_$]/.test(c)) {
      s.skip(endOfIdentifier(src, s.i));
      continue;
    }

    s.skip();
  }

  return s.finish();
}

function isCommentTail(next: string): boolean {
  return next === "" || next === " " || next === "\t" || next === "\n";
}
