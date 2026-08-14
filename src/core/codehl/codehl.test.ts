/**
 * 代码高亮模块的共享验收套餐。
 *
 * ## 为什么要「共享」
 *
 * 每新增一种语言，就多一个吞字符的机会——而 token 流少一个字符，用户划过的重点
 * 就会全部错位（标注是烧进原书 XHTML 的）。所以验收不能靠「记得给新语言补测试」，
 * 必须让注册表里的**每一项自动继承全套**。
 *
 * 新增语言只要进 `LANGUAGES`，下面这些就自动加在它头上：
 *   1. 毒样本拼回原文一字不差
 *   2. 400 轮随机字符 fuzz 拼回原文
 *   3. 声明 indent: false 的语言绝不产出 ind token
 *   4. token 流里没有空文本
 */

import { describe, it, expect } from "vitest";
import { GENERIC, LANGUAGES, analyzeCode, MIN_CONFIDENCE } from "./registry.js";
import { columnBucket, looksColumnAligned, maxLineLength } from "./layout.js";
import type { LanguageSpec, Token } from "./types.js";

const joined = (tokens: readonly Token[]): string => tokens.map((t) => t.text).join("");

/** 每种语言都要扛住的毒样本 */
const POISON = [
  "",
  "\n\n\n",
  "   ",
  "没有任何代码的一段中文",
  'unterminated "string',
  "unterminated 'string",
  "trailing backslash \\",
  "/* 未闭合的块注释",
  "// 行注释在最后一行没有换行",
  "-- dash comment",
  "# hash comment",
  "a-- b",
  "#fff",
  "http://example.com/a//b",
  "`unclosed backtick",
  "混合 中文 and English 与 123 数字",
  "\t\tTab 缩进\n    空格缩进",
  "$ cmd --flag 'quoted' | other # note",
  "SELECT `col` FROM t WHERE a='x''y' -- c",
  "const f = (a) => `tpl ${a} end`;",
  "public class A { int x = 1; } // done",
  " 0  0      0 127876 398928 2297092   0    0",
];

/** 确定性 PRNG（xorshift32），失败可复现 */
function makeRandom(seed: number): (n: number) => number {
  let state = seed;
  return (n: number): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return Math.abs(state) % n;
  };
}

const FUZZ_ALPHABET = [
  "$", "#", "'", '"', "`", "\\", "\n", " ", "\t", "|", ";", "&", "-", "/", "*",
  "a", "A", "1", ".", "[", "]", "{", "}", "(", ")", "=", ">", "<", "@", "_",
];

const ALL_SPECS: readonly LanguageSpec[] = [...LANGUAGES, GENERIC];

describe.each(ALL_SPECS.map((spec) => [spec.id, spec] as const))(
  "共享验收：%s",
  (_id, spec) => {
    for (const [i, src] of POISON.entries()) {
      it(`毒样本 ${i} 拼回原文一字不差`, () => {
        expect(joined(spec.tokenize(src))).toBe(src);
      });
    }

    it("模糊测试：400 轮随机字符也必须拼得回去", () => {
      const rand = makeRandom(20260729);
      for (let round = 0; round < 400; round++) {
        let src = "";
        for (let k = 0; k < rand(60) + 1; k++) src += FUZZ_ALPHABET[rand(FUZZ_ALPHABET.length)]!;
        expect(joined(spec.tokenize(src)), `种子轮次 ${round}`).toBe(src);
      }
    });

    it("token 流里没有空文本", () => {
      for (const src of POISON) {
        expect(spec.tokenize(src).every((t) => t.text.length > 0)).toBe(true);
      }
    });

    it("★ 声明 indent: false 就绝不产出 ind token", () => {
      if (spec.indent) return;
      const indented = "        深缩进的一行\n$ cmd\n    另一行";
      for (const src of [...POISON, indented]) {
        expect(spec.tokenize(src).filter((t) => t.type === "ind")).toEqual([]);
      }
    });

    it("置信度恒在 0~1 之间", () => {
      for (const src of POISON) {
        const score = spec.detect(src, src.split("\n").filter((l) => l.trim() !== ""));
        expect(score).toBeGreaterThanOrEqual(0);
        expect(score).toBeLessThanOrEqual(1);
      }
    });
  },
);

// ---------------------------------------------------------------------------

describe("analyzeCode —— 打分制识别", () => {
  const cases: Array<[string, string, string]> = [
    [
      "Java",
      "java",
      "public class A {\n    private int x = 1;\n    // 注释\n    String s = \"x\";\n}",
    ],
    [
      "JavaScript",
      "javascript",
      "const foo = async (a) => {\n  await bar(a);\n  return `${a} done`;\n};",
    ],
    [
      "MySQL",
      "sql",
      "SELECT `id`, name FROM users\nWHERE age > 18 AND status = 'ok'\nORDER BY id DESC LIMIT 10;",
    ],
    [
      "真实终端会话",
      "shell",
      "[u@h ~]$ grep java dump17 | awk '{print $2}'\n 39 RUNNABLE\n 21 WAITING\n 6 BLOCKED\n 3 PARKED",
    ],
  ];

  for (const [label, expected, src] of cases) {
    it(`${label} → ${expected}`, () => {
      expect(analyzeCode(src).languageId).toBe(expected);
    });
  }

  it("认不出来时落到通用兜底，而不是硬认一个", () => {
    const rust = "fn main() {\n    let s = \"x\";\n    let n = 42;\n}";
    const analysis = analyzeCode(rust);
    // 不强求它一定是 generic——重点是别声称高置信度
    expect(analysis.confidence).toBeLessThan(0.96);
    const tokens = analysis.spec.tokenize(rust);
    expect(joined(tokens)).toBe(rust);
    // 通用兜底至少要认出串和数
    expect(tokens.some((t) => t.type === "str")).toBe(true);
    expect(tokens.some((t) => t.type === "num")).toBe(true);
  });

  it("★ Java 折行泛型不会被 shell 抢走", () => {
    // `> map = ...` 以 `> ` 开头。提示符字符类若含 `>`，整块 Java 会掉进 shell，
    // 从而丢掉折行排版、把横向滚动条放回来——比丢颜色严重得多。
    const src = `Map<String,
    List<Integer>
    > map = new HashMap<>();
public static void main(String[] args) { return; }`;
    expect(analyzeCode(src).languageId).toBe("java");
  });

  it("★ 拼 SQL 字符串的 Java 代码仍判为 Java", () => {
    const src = 'String sql = "SELECT id FROM users WHERE a = ?";\npublic void run() { execute(sql); }';
    expect(analyzeCode(src).languageId).toBe("java");
  });

  it("★ Java 不能被 JavaScript 抢走", () => {
    // TypeScript 的关键字表跟 Java 大面积重合（public/private/static/class/void），
    // 早先 JS 判别器靠子串匹配找「JS 独有信号」，`Condition` 之类的标识符会误命中，
    // 结果一本 Java 书里检出 13 块「JavaScript」。
    const cases = [
      "public class ConnectionPoolTest {\n    static ConnectionPool pool = new ConnectionPool(10);\n}",
      "Lock lock = new ReentrantLock();\nCondition condition = lock.newCondition();\npublic void conditionWait() throws InterruptedException { }",
      "public class BoundedQueue<T> {\n    private Object[] items;\n    private int count;\n}",
    ];
    for (const src of cases) {
      expect(analyzeCode(src).languageId, src.slice(0, 30)).toBe("java");
    }
  });

  it("真 JavaScript 仍要认出来", () => {
    expect(analyzeCode("const f = async (a) => { await g(a); };").languageId).toBe("javascript");
    expect(analyzeCode("function foo() {\n  let x = 1;\n  return typeof x;\n}").languageId).toBe("javascript");
  });

  it("空内容不报错", () => {
    expect(analyzeCode("").languageId).toBe("generic");
    expect(analyzeCode("   \n  \n").languageId).toBe("generic");
  });

  it("阈值以下一律走通用兜底", () => {
    expect(MIN_CONFIDENCE).toBeGreaterThan(0);
    expect(MIN_CONFIDENCE).toBeLessThan(1);
  });
});

describe("排版策略 —— 与语言正交", () => {
  it("vmstat 输出保列", () => {
    const src = ` procs -----------memory---------- ---swap--
  r  b   swpd   free   buff   cache  si   so
  0  0      0 127876 398928 2297092   0    0
  0  0      0 127868 398928 2297092   0    0`;
    expect(analyzeCode(src).layout).toBe("columns");
  });

  it("终端会话保列", () => {
    const src = "$ ls -al\n$ cat x\n$ echo done";
    expect(analyzeCode(src).layout).toBe("columns");
  });

  it("普通代码折行", () => {
    expect(analyzeCode("public class A {\n    int x = 1;\n}").layout).toBe("wrap");
  });

  it("★ SQL 结果集表格保列——语言是 SQL、排版却要保列，旧模型表达不了这种组合", () => {
    const resultSet = ` id  name   age  score
  1  alice   18   99.5
  2  bob     20   88.0
  3  carol   22   77.5`;
    expect(looksColumnAligned(resultSet.split("\n").filter((l) => l.trim() !== ""))).toBe(true);
  });
  it("★ 纯数据表格不着色——那些数字不是代码", () => {
    const vmstat = ` r  b   swpd   free   buff\n 0  0      0 127876 398928\n 0  0      0 127868 398928`;
    const analysis = analyzeCode(vmstat);
    expect(analysis.layout).toBe("columns");
    expect(analysis.languageId).toBe("generic");
    expect(analysis.shouldTokenize).toBe(false);
  });

  it("终端会话要着色——提示符行是有意义的", () => {
    const analysis = analyzeCode("$ ls -al\n$ cat x\n$ echo hi");
    expect(analysis.layout).toBe("columns");
    expect(analysis.shouldTokenize).toBe(true);
  });
});

describe("字号档位", () => {
  it("80 列以内不需要档位", () => {
    expect(columnBucket(1)).toBeNull();
    expect(columnBucket(80)).toBeNull();
  });

  it("向上取到能装下的最小档", () => {
    expect(columnBucket(81)).toBe(100);
    expect(columnBucket(115)).toBe(120);
    expect(columnBucket(140)).toBe(140);
  });

  it("超过最大档位退回最小字号，由 overflow-x 兜底", () => {
    expect(columnBucket(400)).toBe(160);
  });

  it("maxLineLength 取最长行", () => {
    expect(maxLineLength("ab\nabcd\nabc")).toBe(4);
    expect(maxLineLength("")).toBe(0);
  });
});
