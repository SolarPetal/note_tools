/**
 * 终端会话（shell）。
 *
 * ## 逐行判别，而不是整块判别
 *
 * 块级识别难免误判。这里把判断下沉到行：**只给确实像提示符行的行着色**，输出行
 * 整行原样进 buf。于是即使一段 vmstat 被误判成 shell，也不会去染它的数据行——
 * 损失退化为零。
 *
 * ## 绝不产出 ind token
 *
 * `.nt-d-ind` 用负字距压缩空格，那是给代码缩进的。终端输出的列对齐靠空格撑，
 * 压一下就全错位。`indent: false` 由共享测试套餐强制校验。
 */

import type { LanguageSpec, Token } from "../types.js";
import { Scanner, endOfLineComment, endOfQuoted } from "../scanner.js";

/** 行首提示符：可选的 `[user@host ~]` 前缀 + `$` 或 `#` + 空白 + 非空白 */
export const PROMPT_RE = /^(\s*)((?:\[[^\]]*\]\s*)?[$#])(\s+)(?=\S)/;

/**
 * 刻意不含 `>`：Java 里折行的泛型（`> map = new HashMap<>();`）以 `> ` 开头，
 * 一行毒药就能把整块 Java 拖进 shell，从而丢掉折行排版、把横向滚动条放回来——
 * 那比丢颜色严重得多。
 */

export function isPromptLine(line: string): boolean {
  return PROMPT_RE.test(line);
}

export function tokenizeShell(src: string): Token[] {
  const s = new Scanner(src);

  while (!s.done) {
    const nl = src.indexOf("\n", s.i);
    const end = nl < 0 ? src.length : nl;
    const line = src.slice(s.i, end);

    const m = PROMPT_RE.exec(line);
    if (!m) {
      s.skip(end); // 输出行：一个字节都不碰
    } else {
      const [, lead = "", prompt = "", gap = ""] = m;
      s.skip(s.i + lead.length);
      s.emit("prompt", s.i + prompt.length);
      s.skip(s.i + gap.length);
      scanCommand(s, end);
    }

    if (nl >= 0) s.skip(nl + 1); // 换行归普通文本
    else break;
  }

  return s.finish();
}

/**
 * 扫描提示符之后的命令部分。
 *
 * 管道与 `;` `&&` 之后的第一个词同样是命令，用 `expectCmd` 跟踪。
 */
function scanCommand(s: Scanner, lineEnd: number): void {
  let expectCmd = true;

  while (s.i < lineEnd) {
    const c = s.peek();

    if (/\s/.test(c)) {
      s.skip();
      continue;
    }

    if (c === "|" || c === ";" || c === "&") {
      s.skip();
      expectCmd = true;
      continue;
    }

    if (c === '"' || c === "'") {
      // 单引号在 shell 里不处理转义
      s.emit("str", Math.min(endOfQuoted(s.src, s.i, c, { escapes: c === '"' }), lineEnd));
      expectCmd = false;
      continue;
    }

    if (c === "#") {
      s.emit("cmt", Math.min(endOfLineComment(s.src, s.i), lineEnd));
      return;
    }

    const wordEnd = endOfWord(s.src, s.i, lineEnd);
    if (c === "-") {
      s.emit("flag", wordEnd);
      expectCmd = false;
      continue;
    }

    if (expectCmd) s.emit("cmd", wordEnd);
    else s.skip(wordEnd);
    expectCmd = false;
  }
}

function endOfWord(src: string, from: number, limit: number): number {
  let j = from;
  while (j < limit && !/[\s|;&"']/.test(src[j]!)) j++;
  return j === from ? from + 1 : j;
}

function detect(_text: string, lines: readonly string[]): number {
  if (lines.length === 0) return 0;
  const prompts = lines.filter(isPromptLine).length;
  if (prompts === 0) return 0;

  // 绝对数 + 位置双信号。真实会话是「一行命令 + 一堆输出」，比值常低于 0.05，
  // 光看比例会全部漏判；而命令总在最前面，位置信号很稳。
  const ratio = prompts / lines.length;
  if (ratio > 0.25) return Math.min(0.95, 0.6 + ratio);
  return isPromptLine(lines[0]!) ? 0.7 : 0.35;
}

export const shell: LanguageSpec = {
  id: "shell",
  label: "Shell",
  indent: false,
  detect,
  tokenize: tokenizeShell,
};
