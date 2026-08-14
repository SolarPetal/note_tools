/**
 * 跨书标注检索测试。
 *
 * 检索面**只有引文与批注**，不含 prefix/suffix 上下文，也不含全书正文
 * （DESIGN.md §1 把全文检索列为非目标）。这条边界是本组测试的重点：
 * 边界一松，用户就会搜到自己根本没标过的段落，结果列表随即失去可信度。
 */

import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Annotation } from "../annotate/store.js";
import { searchAnnotations } from "./annotations.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

async function tempDir(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "note-tools-search-test-"));
  tempDirs.push(directory);
  return directory;
}

interface AnnotationSpec {
  id: string;
  exact: string;
  note?: string;
  color?: string;
  prefix?: string;
  suffix?: string;
  start?: number;
}

function annotationOf(spec: AnnotationSpec): Annotation {
  return {
    id: spec.id,
    anchorId: `hl-${spec.id}`,
    chapter: "Text/ch1.xhtml",
    target: {
      source: "Text/ch1.xhtml",
      selector: [
        {
          type: "TextQuoteSelector",
          exact: spec.exact,
          prefix: spec.prefix ?? "",
          suffix: spec.suffix ?? "",
        },
        { type: "TextPositionSelector", start: spec.start ?? 0, end: (spec.start ?? 0) + spec.exact.length },
      ],
    },
    ...(spec.note ? { body: { type: "TextualBody" as const, value: spec.note, format: "text/plain" as const } } : {}),
    ...(spec.color ? { color: spec.color } : {}),
    created: "2026-08-01T00:00:00.000Z",
  };
}

/** 在书库里放一本「已完成导入」的书（listShelf/检索都以 index.json 为准） */
async function putBook(
  libraryDir: string,
  bookId: string,
  title: string,
  specs: AnnotationSpec[],
  creator = "测试作者",
): Promise<void> {
  const dir = path.join(libraryDir, bookId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "index.json"),
    JSON.stringify({
      version: 1,
      book: { title, creator, spineCount: 10 },
      annotations: specs.map(annotationOf),
      updatedAt: "2026-08-01T00:00:00.000Z",
    }),
    "utf8",
  );
}

const LIMIT = 100;
const search = (lib: string, query: string, colors?: readonly string[]) =>
  searchAnnotations(lib, { query, colors: colors as never, limit: LIMIT });

// ---------------------------------------------------------------------------

describe("searchAnnotations —— 命中面", () => {
  it("跨书命中，带正确的书名与 bookId", async () => {
    const lib = await tempDir();
    await putBook(lib, "1111111111111111", "并发编程", [
      { id: "a", exact: "volatile 的内存语义" },
    ]);
    await putBook(lib, "2222222222222222", "深入 JVM", [
      { id: "b", exact: "happens-before 规则" },
      { id: "c", exact: "另一段与 volatile 有关的话" },
    ]);

    const result = await search(lib, "volatile");
    expect(result.total).toBe(2);
    expect(result.hits.map((h) => h.bookTitle).sort()).toEqual(["并发编程", "深入 JVM"]);
    expect(result.hits.map((h) => h.bookId).sort()).toEqual([
      "1111111111111111",
      "2222222222222222",
    ]);
    expect(result.hits[0]!.bookCreator).toBe("测试作者");
  });

  it("引文命中与批注命中都找得到，field 标记正确", async () => {
    const lib = await tempDir();
    await putBook(lib, "1111111111111111", "书", [
      { id: "a", exact: "栈帧的建立与销毁" },
      { id: "b", exact: "完全无关的一段", note: "这里和栈帧有关，回头查" },
    ]);

    const result = await search(lib, "栈帧");
    expect(result.total).toBe(2);
    const byId = new Map(result.hits.map((h) => [h.annotation.id, h.field]));
    expect(byId.get("a")).toBe("quote");
    expect(byId.get("b")).toBe("note");
  });

  it("★ prefix / suffix 不参与匹配——那是上下文，不是用户标注的内容", async () => {
    // 这条守的是结果的可信度：如果上下文也算命中，用户会搜到自己
    // 根本没划过的段落，结果列表立刻变得没法信任。
    const lib = await tempDir();
    await putBook(lib, "1111111111111111", "书", [
      {
        id: "a",
        exact: "被划中的这一句",
        prefix: "前面提到过 volatile，",
        suffix: "，后面还会讲 volatile",
      },
    ]);

    expect((await search(lib, "volatile")).total).toBe(0);
    expect((await search(lib, "被划中")).total).toBe(1); // 反证：引文本身搜得到
  });

  it("引文与批注同时命中时，算作引文命中（引文是标注的主体）", async () => {
    const lib = await tempDir();
    await putBook(lib, "1111111111111111", "书", [
      { id: "a", exact: "内存屏障", note: "内存屏障的四种类型" },
    ]);
    const result = await search(lib, "内存屏障");
    expect(result.total).toBe(1);
    expect(result.hits[0]!.field).toBe("quote");
  });
});

describe("searchAnnotations —— 归一化与筛选", () => {
  it("大小写与全角半角都能对上", async () => {
    const lib = await tempDir();
    await putBook(lib, "1111111111111111", "书", [
      { id: "a", exact: "Volatile 与 CAS" },
      { id: "b", exact: "ＡＢＣ 全角标题" },
    ]);

    expect((await search(lib, "volatile")).total).toBe(1);
    expect((await search(lib, "VOLATILE")).total).toBe(1);
    expect((await search(lib, "ＶＯＬＡＴＩＬＥ")).total).toBe(1); // 全角查半角
    expect((await search(lib, "abc")).total).toBe(1); // 半角查全角
  });

  it("★ 正则元字符当普通文本处理，不被当模式", async () => {
    // 检索走 String.includes，从不编译正则。`.*` 就是这两个字符。
    const lib = await tempDir();
    await putBook(lib, "1111111111111111", "书", [
      { id: "a", exact: "写法是 .* 这样的通配" },
      { id: "b", exact: "完全无关的一段文字" },
    ]);

    expect((await search(lib, ".*")).total).toBe(1); // 只命中真含 `.*` 的那条
    expect((await search(lib, "[a-z]")).total).toBe(0);
    expect((await search(lib, "(")).total).toBe(0);
  });

  it("按颜色筛选；★ 没有 color 字段的老标注按 amber 归类", async () => {
    const lib = await tempDir();
    await putBook(lib, "1111111111111111", "书", [
      { id: "old", exact: "关键词 一" }, // 老标注，无 color
      { id: "sky", exact: "关键词 二", color: "sky" },
      { id: "mint", exact: "关键词 三", color: "mint" },
    ]);

    expect((await search(lib, "关键词")).total).toBe(3);
    expect((await search(lib, "关键词", ["sky"])).hits.map((h) => h.annotation.id)).toEqual(["sky"]);
    // 无 color 的那条必须落进 amber 桶，与显示口径一致
    expect((await search(lib, "关键词", ["amber"])).hits.map((h) => h.annotation.id)).toEqual([
      "old",
    ]);
    expect((await search(lib, "关键词", ["sky", "mint"])).total).toBe(2);
  });

  it("书内按正文位置升序，不是写入顺序", async () => {
    const lib = await tempDir();
    await putBook(lib, "1111111111111111", "书", [
      { id: "late", exact: "关键词 后面的", start: 900 },
      { id: "early", exact: "关键词 前面的", start: 10 },
      { id: "mid", exact: "关键词 中间的", start: 400 },
    ]);
    const result = await search(lib, "关键词");
    expect(result.hits.map((h) => h.annotation.id)).toEqual(["early", "mid", "late"]);
  });
});

describe("searchAnnotations —— 边界与容错", () => {
  it("空查询与纯空白查询返回空结果，不抛错", async () => {
    const lib = await tempDir();
    await putBook(lib, "1111111111111111", "书", [{ id: "a", exact: "随便一段" }]);

    for (const query of ["", "   ", "\t\n"]) {
      const result = await searchAnnotations(lib, { query, limit: LIMIT });
      expect(result).toEqual({ hits: [], total: 0, truncated: false });
    }
  });

  it("★ 截断要如实上报：total 是真实总数，不是 hits.length", async () => {
    const lib = await tempDir();
    await putBook(
      lib,
      "1111111111111111",
      "书",
      Array.from({ length: 25 }, (_, i) => ({ id: `a${i}`, exact: `关键词 第 ${i} 处`, start: i })),
    );

    const result = await searchAnnotations(lib, { query: "关键词", limit: 10 });
    expect(result.hits).toHaveLength(10);
    expect(result.total).toBe(25);
    expect(result.truncated).toBe(true);

    const full = await searchAnnotations(lib, { query: "关键词", limit: 100 });
    expect(full.truncated).toBe(false);
    expect(full.total).toBe(25);
  });

  it("残骸目录与缺 index.json 的目录一律跳过", async () => {
    const lib = await tempDir();
    await putBook(lib, "1111111111111111", "正常书", [{ id: "a", exact: "关键词 在这" }]);
    await fs.mkdir(path.join(lib, ".import-abc"), { recursive: true });
    await fs.mkdir(path.join(lib, ".trash-def"), { recursive: true });
    await fs.mkdir(path.join(lib, "3333333333333333"), { recursive: true }); // 没有 index.json

    const result = await search(lib, "关键词");
    expect(result.total).toBe(1);
    expect(result.hits[0]!.bookTitle).toBe("正常书");
  });

  it("★ 一本书的索引坏了，其余照常返回", async () => {
    const lib = await tempDir();
    await putBook(lib, "1111111111111111", "好书", [{ id: "a", exact: "关键词 在这" }]);
    const broken = path.join(lib, "2222222222222222");
    await fs.mkdir(broken, { recursive: true });
    await fs.writeFile(path.join(broken, "index.json"), "{ 这不是合法 JSON", "utf8");

    const result = await search(lib, "关键词");
    expect(result.total).toBe(1); // 坏的那本被跳过，不是整体失败
  });

  it("结构不对的标注条目跳过，不带塌整本书", async () => {
    const lib = await tempDir();
    const dir = path.join(lib, "1111111111111111");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "index.json"),
      JSON.stringify({
        version: 1,
        book: { title: "半坏的书" },
        annotations: [
          null,
          "字符串",
          { id: "缺字段" },
          annotationOf({ id: "good", exact: "关键词 完好的一条" }),
        ],
        updatedAt: "",
      }),
      "utf8",
    );

    const result = await search(lib, "关键词");
    expect(result.total).toBe(1);
    expect(result.hits[0]!.annotation.id).toBe("good");
  });

  it("书库目录不存在时返回空结果，不抛错", async () => {
    const lib = await tempDir();
    const result = await search(path.join(lib, "根本没有这个目录"), "关键词");
    expect(result).toEqual({ hits: [], total: 0, truncated: false });
  });
});
