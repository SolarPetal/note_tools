/**
 * JavaScript / TypeScript。
 *
 * 两处比 Java 麻烦：
 *   - 模板串是**跨行**的，且里面可以嵌 `${}`；这里整段当字符串处理，不解析插值，
 *     够用且绝不会吞错边界
 *   - 正则字面量 `/.../ ` 与除号无法可靠区分。**刻意不识别正则**——代价是正则里的
 *     内容不上色；收益是绝不会把半页代码误染成注释。为此 `//` 判定加了两道守卫：
 *     前一个字符不能是 `:`（URL）也不能是 `\`（`/\//g` 这种转义斜杠）
 */

import type { LanguageSpec, Token } from "../types.js";
import {
  Scanner,
  endOfBlockComment,
  endOfIdentifier,
  endOfIndent,
  endOfLineComment,
  endOfNumber,
  endOfQuoted,
  isNumberStart,
} from "../scanner.js";

const KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger",
  "default", "delete", "do", "else", "export", "extends", "finally", "for", "function",
  "get", "if", "import", "in", "instanceof", "let", "new", "of", "return", "set", "static",
  "super", "switch", "this", "throw", "try", "typeof", "var", "void", "while", "with", "yield",
  // TypeScript
  "abstract", "as", "declare", "enum", "implements", "interface", "namespace", "private",
  "protected", "public", "readonly", "satisfies", "type",
]);

const LITERALS = new Set(["true", "false", "null", "undefined", "NaN", "Infinity"]);

export function tokenizeJavaScript(src: string): Token[] {
  const s = new Scanner(src);
  let atLineStart = true;

  while (!s.done) {
    const c = s.peek();

    if (atLineStart && (c === " " || c === "\t")) {
      s.emit("ind", endOfIndent(src, s.i));
      atLineStart = false;
      continue;
    }
    if (c === "\n") {
      s.skip();
      atLineStart = true;
      continue;
    }
    atLineStart = false;

    if (c === "/" && s.peek(1) === "*") {
      s.emit("cmt", endOfBlockComment(src, s.i + 2, "*/"));
      continue;
    }
    if (c === "/" && s.peek(1) === "/" && src[s.i - 1] !== ":" && src[s.i - 1] !== "\\") {
      s.emit("cmt", endOfLineComment(src, s.i));
      continue;
    }

    if (c === "`") {
      s.emit("str", endOfQuoted(src, s.i, "`", { escapes: true, multiline: true }));
      continue;
    }
    if (c === '"' || c === "'") {
      s.emit("str", endOfQuoted(src, s.i, c, { escapes: true }));
      continue;
    }

    // 装饰器
    if (c === "@" && /[A-Za-z_$]/.test(s.peek(1))) {
      let j = s.i + 1;
      while (j < src.length && /[\w.$]/.test(src[j]!)) j++;
      s.emit("ann", j);
      continue;
    }

    if (isNumberStart(src, s.i)) {
      s.emit("num", endOfNumber(src, s.i));
      continue;
    }

    if (/[A-Za-z_$]/.test(c)) {
      const end = endOfIdentifier(src, s.i);
      const word = src.slice(s.i, end);
      if (KEYWORDS.has(word)) s.emit("kw", end);
      else if (LITERALS.has(word)) s.emit("lit", end);
      else if (/^[A-Z]/.test(word)) s.emit("type", end);
      else s.skip(end);
      continue;
    }

    s.skip();
  }

  return s.finish();
}

/**
 * 真正 JS 独有的词，用来把它和 Java 分开。
 *
 * 上面那份 KEYWORDS 为了切词把 TypeScript 的 `public` / `private` / `static` /
 * `class` / `void` 都收了进去——**那批词跟 Java 大面积重合**，拿它们打分会让一段
 * 普通 Java 在两边都拿高分。所以判别只认这一小撮：
 *
 *   - `const` 虽是 Java 保留字，但 Java 从不使用它，出现即 JS
 *   - `var` **不在**列表里：Java 10+ 也有 var
 *   - 必须**整词**匹配。早先用子串匹配，`Condition` 之类的标识符会误命中
 */
const JS_EXCLUSIVE = new Set([
  "function", "const", "let", "async", "await", "typeof", "undefined",
  "prototype", "console", "require", "export", "document", "window",
]);

function detect(text: string): number {
  if (!/[;{}=]/.test(text)) return 0;

  const words = text.match(/[A-Za-z_$][\w$]*/g) ?? [];
  if (words.length === 0) return 0;

  // 箭头函数是最强的单一信号，直接记两分
  const exclusive = words.filter((w) => JS_EXCLUSIVE.has(w)).length + (/=>/.test(text) ? 2 : 0);
  if (exclusive === 0) return 0;

  const hits = words.filter((w) => KEYWORDS.has(w) || LITERALS.has(w)).length;
  return Math.min(0.95, 0.45 + exclusive * 0.1 + (hits / words.length) * 0.2);
}

export const javascript: LanguageSpec = {
  id: "javascript",
  label: "JavaScript",
  indent: true,
  detect,
  tokenize: tokenizeJavaScript,
};
