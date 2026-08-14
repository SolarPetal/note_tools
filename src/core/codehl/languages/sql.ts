/**
 * SQL（MySQL 方言）。
 *
 * 与 C 系的差别集中在三处，都得单独处理：
 *   - 注释有三种：`-- `（标准，**必须带空格**）、`#`（MySQL 特有）、`/* *\/`
 *   - 字符串里用 `''` 叠写来转义单引号，同时 MySQL 也认反斜杠转义
 *   - 反引号包的是**标识符**（表名/列名），不是字符串，单独归为 type
 *
 * 关键字大小写不敏感——书里 `SELECT` 和 `select` 都常见。
 */

import type { LanguageSpec, Token } from "../types.js";
import {
  Scanner,
  endOfBlockComment,
  endOfIdentifier,
  endOfIndent,
  endOfLineComment,
  endOfNumber,
  isNumberStart,
} from "../scanner.js";

const KEYWORDS = new Set([
  "select", "from", "where", "insert", "into", "values", "update", "set", "delete", "create",
  "alter", "drop", "truncate", "table", "database", "schema", "index", "view", "trigger",
  "procedure", "function", "join", "inner", "left", "right", "full", "outer", "cross", "on",
  "using", "group", "by", "order", "having", "limit", "offset", "union", "all", "distinct",
  "as", "and", "or", "not", "in", "exists", "between", "like", "is", "asc", "desc",
  "primary", "key", "foreign", "references", "unique", "constraint", "default", "auto_increment",
  "engine", "charset", "collate", "unsigned", "zerofill", "comment",
  "int", "integer", "bigint", "smallint", "tinyint", "decimal", "numeric", "float", "double",
  "char", "varchar", "text", "blob", "date", "datetime", "timestamp", "time", "year", "enum",
  "begin", "commit", "rollback", "transaction", "start", "lock", "unlock", "tables",
  "explain", "show", "describe", "desc", "use", "grant", "revoke", "flush", "analyze", "optimize",
  "case", "when", "then", "else", "end", "if", "ifnull", "coalesce", "cast", "convert",
  "count", "sum", "avg", "min", "max", "with", "recursive", "over", "partition", "window",
]);

const LITERALS = new Set(["null", "true", "false", "unknown"]);

export function tokenizeSql(src: string): Token[] {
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

    // `-- ` 必须带空白，否则 `a--b` 与 `--flag` 会被吞
    if (c === "-" && s.peek(1) === "-" && isCommentTail(s.peek(2))) {
      s.emit("cmt", endOfLineComment(src, s.i));
      continue;
    }
    if (c === "#") {
      s.emit("cmt", endOfLineComment(src, s.i));
      continue;
    }
    if (c === "/" && s.peek(1) === "*") {
      s.emit("cmt", endOfBlockComment(src, s.i + 2, "*/"));
      continue;
    }

    // 单/双引号串：MySQL 认 `''` 叠写与反斜杠两种转义
    if (c === "'" || c === '"') {
      s.emit("str", endOfSqlString(src, s.i, c));
      continue;
    }

    // 反引号包的是标识符，不是字符串
    if (c === "`") {
      const close = src.indexOf("`", s.i + 1);
      s.emit("type", close < 0 ? src.length : close + 1);
      continue;
    }

    if (isNumberStart(src, s.i)) {
      s.emit("num", endOfNumber(src, s.i));
      continue;
    }

    if (/[A-Za-z_]/.test(c)) {
      const end = endOfIdentifier(src, s.i);
      const word = src.slice(s.i, end).toLowerCase();
      if (KEYWORDS.has(word)) s.emit("kw", end);
      else if (LITERALS.has(word)) s.emit("lit", end);
      else s.skip(end);
      continue;
    }

    s.skip();
  }

  return s.finish();
}

function endOfSqlString(src: string, from: number, quote: string): number {
  let j = from + 1;
  while (j < src.length) {
    const c = src[j]!;
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === quote) {
      if (src[j + 1] === quote) {
        j += 2; // '' 叠写转义
        continue;
      }
      return Math.min(j + 1, src.length);
    }
    if (c === "\n") return j; // 未闭合的串绝不跨行吃掉后文
    j++;
  }
  return src.length;
}

function isCommentTail(next: string): boolean {
  return next === "" || next === " " || next === "\t" || next === "\n";
}

function detect(text: string): number {
  const words = text.match(/[A-Za-z_][\w]*/g) ?? [];
  if (words.length === 0) return 0;

  const lower = words.map((w) => w.toLowerCase());
  const hits = lower.filter((w) => KEYWORDS.has(w)).length;
  if (hits < 2) return 0;

  // 光有关键字还不够——`int`、`key`、`count` 这些在 Java 里也常见。
  // 要求出现一个真正的 SQL 动词，才认为这是 SQL。
  const verbs = ["select", "insert", "update", "delete", "create", "alter", "drop", "explain", "show"];
  if (!lower.some((w) => verbs.includes(w))) return 0;

  // 有花括号基本就是 C 系代码里在拼 SQL 字符串，不是 SQL 本身
  const penalty = /[{}]/.test(text) ? 0.35 : 0;
  return Math.max(0, Math.min(0.95, 0.6 + hits / words.length - penalty));
}

export const sql: LanguageSpec = {
  id: "sql",
  label: "SQL",
  indent: true,
  detect,
  tokenize: tokenizeSql,
};
