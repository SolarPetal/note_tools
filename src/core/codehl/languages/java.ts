/**
 * Java（也顺带覆盖 C / C++ / C# 这类 C 系语法的书内片段）。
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
  "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class", "const",
  "continue", "default", "do", "double", "else", "enum", "extends", "final", "finally", "float",
  "for", "goto", "if", "implements", "import", "instanceof", "int", "interface", "long", "native",
  "new", "package", "private", "protected", "public", "return", "short", "static", "strictfp",
  "super", "switch", "synchronized", "this", "throw", "throws", "transient", "try", "void",
  "volatile", "while", "var", "record", "sealed", "yield",
]);

const LITERALS = new Set(["true", "false", "null"]);

export function tokenizeJava(src: string): Token[] {
  const s = new Scanner(src);
  let atLineStart = true;

  while (!s.done) {
    const c = s.peek();

    // 行首缩进 → 单独成 token，供 CSS 压缩显示宽度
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

    if (c === "/" && s.peek(1) === "/") {
      s.emit("cmt", endOfLineComment(src, s.i));
      continue;
    }
    if (c === "/" && s.peek(1) === "*") {
      s.emit("cmt", endOfBlockComment(src, s.i + 2, "*/"));
      continue;
    }

    // 字符串必须早于兜底，否则 "http://x" 里的 // 会被注释分支抢走
    if (c === '"' || c === "'") {
      s.emit("str", endOfQuoted(src, s.i, c, { escapes: true }));
      continue;
    }

    if (c === "@" && /[A-Za-z_]/.test(s.peek(1))) {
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

function detect(text: string): number {
  const hasStructure = /[;{}]/.test(text);
  if (!hasStructure) return 0;

  const words = text.match(/[A-Za-z_$][\w$]*/g) ?? [];
  if (words.length === 0) return 0;
  const hits = words.filter((w) => KEYWORDS.has(w) || LITERALS.has(w)).length;

  // 零关键字但有语句结构 + 注释符：书里常见的伪代码（`memory = allocate(); // 1`），
  // 按 C 系上色也比留一片灰强，但置信度压低，让真正的语言优先。
  if (hits === 0) return /\/\/|\/\*/.test(text) ? 0.3 : 0;
  if (hits === 1) return 0.4;

  return Math.min(0.95, 0.5 + hits / words.length);
}

export const java: LanguageSpec = {
  id: "java",
  label: "Java",
  indent: true,
  detect,
  tokenize: tokenizeJava,
};
