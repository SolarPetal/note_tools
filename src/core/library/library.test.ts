/**
 * 书库集成测试。
 *
 * 这里验的是小宝那句原话：**「下次接着看的时候，重点还在」**。
 *
 * 实现上它依赖两件事同时成立：
 *   1. 同一本书第二次打开时，指纹能认出来，复用既有 workspace（而不是重新解包覆盖）
 *   2. 标注烧在 XHTML 里，所以「复用 workspace」自动等于「标注还在」
 *
 * 只要这条链路通了，持久化就是免费的——没有"恢复标注"这一步。
 */

import { describe, it, expect, afterAll } from "vitest";
import { promises as fs, existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import JSZip from "jszip";
import {
  openBook,
  listShelf,
  groupShelf,
  shelfProgress,
  saveReadingState,
  loadReadingState,
  deleteBook,
  sweepLibraryResidue,
  type BookMeta,
} from "./library.js";
import { parseXhtml, serializeXhtml, assertMarkedBodyUnchanged } from "../epub/integrity.js";
import { applyHighlight, resolveOffset, allTextNodes } from "../annotate/highlight.js";
import { attachNote } from "../annotate/note.js";
import { rebuildFromWorkspace, saveStore } from "../annotate/store.js";
import { MIMETYPE } from "../epub/ocf.js";
import { EpubPathError } from "../epub/paths.js";
import { createEpubFixture } from "../../test/fixtures/epub.js";

import { SAMPLE_EPUB, hasSample } from "../../test/sample.js";
const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "note-tools-lib-"));
  tempDirs.push(d);
  return d;
}

afterAll(async () => {
  for (const d of tempDirs) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

interface SyntheticBookOptions {
  opfPath: string;
  chapterPath: string;
  manifestHref?: string;
  /** 换正文 = 换内容指纹 = 换 bookId。需要「两本不同的书」时用它 */
  text?: string;
}

const SYNTHETIC_BODY = "这是一段用于验证书籍指纹和批注持久化的正文。".repeat(20);
const FIXTURE_BODY = "Deterministic fixture text for workspace reuse and annotation persistence. ".repeat(12);
const FIXTURE_TIMESTAMP = "2026-07-28T00:00:00.000Z";

async function syntheticBook(opts: SyntheticBookOptions): Promise<string> {
  const dir = await tempDir();
  const epub = path.join(dir, "book.epub");
  const zip = new JSZip();
  const href =
    opts.manifestHref ?? path.posix.relative(path.posix.dirname(opts.opfPath), opts.chapterPath);

  zip.file("mimetype", MIMETYPE, { compression: "STORE" });
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?>
<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
  <rootfiles><rootfile full-path="${opts.opfPath}" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
  );
  zip.file(
    opts.opfPath,
    `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>同一本测试书</dc:title><dc:creator>测试作者</dc:creator><dc:identifier>id</dc:identifier></metadata>
  <manifest><item id="ch" href="${href}" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="ch"/></spine>
</package>`,
  );
  zip.file(
    opts.chapterPath,
    `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>章节</title></head><body><h1>第一章</h1><p>${opts.text ?? SYNTHETIC_BODY}</p></body></html>`,
  );
  await fs.writeFile(
    epub,
    await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }),
  );
  return epub;
}

/** 模拟用户在某一章划一处重点并写批注，走的是渲染进程那条真实链路 */
async function markChapter(
  root: string,
  chapterPath: string,
  groupId: string,
  note: string,
): Promise<string> {
  const abs = path.join(root, chapterPath);
  const before = await fs.readFile(abs, "utf8");

  const doc = parseXhtml(before);
  const body = doc.getElementsByTagName("body")[0] as unknown as Element;
  applyHighlight(resolveOffset(body, 80), resolveOffset(body, 130), { groupId });
  attachNote(body, groupId, note);

  const after = serializeXhtml(doc);
  // 主进程写盘前的那道闸，这里也走一遍
  const check = assertMarkedBodyUnchanged(before, after);
  expect(check.ok, check.detail).toBe(true);

  await fs.writeFile(abs, after, "utf8");
  return after;
}

describe("repository EPUB fixtures — deterministic library flows", () => {
  it.each([
    { version: "2.0" as const, titles: ["EPUB 2 Preface", "EPUB 2 Main Chapter"] },
    { version: "3.0" as const, titles: ["EPUB 3 Preface", "EPUB 3 Main Chapter"] },
  ])("imports $version chapter titles from its navigation document", async ({ version, titles }) => {
    const fixtureDir = await tempDir();
    const libraryDir = await tempDir();
    const fixture = await createEpubFixture(fixtureDir, {
      version,
      title: `Fixture Book ${version}`,
      identifier: `urn:fixture:${version}`,
      chapters: titles.map((title, index) => ({
        id: `chapter-${index + 1}`,
        href: `Text/chapter-${index + 1}.xhtml`,
        title,
        body: `<p>${FIXTURE_BODY}</p>`,
      })),
    });

    const book = await openBook(fixture.epubPath, libraryDir);

    expect(book.reused).toBe(false);
    expect(book.epubVersion).toBe(version);
    expect(book.chapters.map((chapter) => chapter.label)).toEqual(titles);
    expect(book.chapters.map((chapter) => chapter.href)).toEqual(
      fixture.chapters.map((chapter) => chapter.href),
    );
    expect(book.chapters.map((chapter) => chapter.path)).toEqual(
      fixture.chapters.map((chapter) => chapter.path),
    );
    for (const chapter of book.chapters) {
      expect(existsSync(path.join(book.root, chapter.path))).toBe(true);
    }
  });

  it("recognizes a renamed copy, reuses its workspace, and keeps highlight plus note", async () => {
    const fixtureDir = await tempDir();
    const renamedDir = await tempDir();
    const libraryDir = await tempDir();
    const fixture = await createEpubFixture(fixtureDir, {
      fileName: "fixture-original.epub",
      title: "Rename-safe Fixture",
      identifier: "urn:fixture:rename-safe",
      chapters: [{
        id: "main",
        href: "Text/main.xhtml",
        title: "Persistent Chapter",
        body: `<p>${FIXTURE_BODY}</p>`,
      }],
    });

    const first = await openBook(fixture.epubPath, libraryDir);
    const target = first.chapters[0]!;
    await markChapter(first.root, target.path, "fixture-reopen", "fixture note survives reopen");

    const renamed = path.join(renamedDir, "a-completely-different-name.epub");
    await fs.copyFile(fixture.epubPath, renamed);
    const reopened = await openBook(renamed, libraryDir);

    expect(reopened.reused).toBe(true);
    expect(reopened.id).toBe(first.id);
    expect(reopened.root).toBe(first.root);
    expect(reopened.chapters.map((chapter) => chapter.label)).toEqual(["Persistent Chapter"]);

    const persisted = await fs.readFile(path.join(reopened.root, target.path), "utf8");
    expect(persisted).toContain('data-hl="fixture-reopen"');
    expect(persisted).toContain("fixture note survives reopen");

    const rebuilt = await rebuildFromWorkspace(
      reopened.root,
      reopened.opfPath,
      () => new Date(FIXTURE_TIMESTAMP),
    );
    expect(rebuilt.warnings).toEqual([]);
    expect(rebuilt.annotations).toHaveLength(1);
    expect(rebuilt.annotations[0]?.id).toBe("fixture-reopen");
    expect(rebuilt.annotations[0]?.body?.value).toBe("fixture note survives reopen");

    const importedBooks = (await fs.readdir(libraryDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory());
    expect(importedBooks).toHaveLength(1);
  });
});

describe("书库 —— synthetic 导入事务", () => {
  it("同正文不同 OPF/章节布局复用旧 workspace 与旧 container", async () => {
    const firstEpub = await syntheticBook({
      opfPath: "OEBPS/content.opf",
      chapterPath: "OEBPS/Text/ch.xhtml",
    });
    const secondEpub = await syntheticBook({
      opfPath: "OPS/package.opf",
      chapterPath: "Text/ch.xhtml",
    });
    const lib = await tempDir();

    const first = await openBook(firstEpub, lib);
    expect(first.reused).toBe(false);
    expect(first.chapters[0]?.path).toBe("OEBPS/Text/ch.xhtml");
    await markChapter(first.root, first.chapters[0]!.path, "old-layout", "必须留在旧布局");

    const second = await openBook(secondEpub, lib);
    expect(second.reused).toBe(true);
    expect(second.id).toBe(first.id);
    expect(second.root).toBe(first.root);
    expect(second.opfPath).toBe("OEBPS/content.opf");
    expect(second.chapters[0]?.path).toBe("OEBPS/Text/ch.xhtml");
    expect(second.fingerprint.contentHash).toBe(first.fingerprint.contentHash);

    const xhtml = await fs.readFile(path.join(second.root, second.chapters[0]!.path), "utf8");
    expect(xhtml).toContain('data-hl="old-layout"');
    expect(xhtml).toContain("必须留在旧布局");
    expect((await fs.readdir(lib)).filter((name) => name.startsWith(".import-"))).toEqual([]);
  });

  it("manifest 路径越界时失败且清理候选目录", async () => {
    const epub = await syntheticBook({
      opfPath: "OPS/package.opf",
      chapterPath: "OPS/ch.xhtml",
      manifestHref: "../../escape.xhtml",
    });
    const lib = await tempDir();

    await expect(openBook(epub, lib)).rejects.toBeInstanceOf(EpubPathError);
    expect(await fs.readdir(lib)).toEqual([]);
  });

  it("既有 bookDir 不完整时明确报错，且不向其中混合复制", async () => {
    const epub = await syntheticBook({
      opfPath: "OPS/package.opf",
      chapterPath: "OPS/ch.xhtml",
    });
    const lib = await tempDir();
    const first = await openBook(epub, lib);
    await fs.rm(path.join(first.bookDir, "original.epub"));

    await expect(openBook(epub, lib)).rejects.toThrow(/书库目录不完整.*original\.epub/);
    expect((await fs.readdir(lib)).filter((name) => name.startsWith(".import-"))).toEqual([]);
    expect(existsSync(path.join(first.bookDir, "workspace"))).toBe(true);
    expect(existsSync(path.join(first.bookDir, "original.epub"))).toBe(false);
  });

  it("并发导入同一 fingerprint 只提交一个完整目录", async () => {
    const epub = await syntheticBook({
      opfPath: "OPS/package.opf",
      chapterPath: "Text/ch.xhtml",
    });
    const lib = await tempDir();

    const [a, b] = await Promise.all([openBook(epub, lib), openBook(epub, lib)]);
    expect(a.id).toBe(b.id);
    expect([a.reused, b.reused].sort()).toEqual([false, true]);
    expect(await fs.readdir(lib)).toEqual([a.id]);
    expect(existsSync(path.join(lib, a.id, "workspace"))).toBe(true);
    expect(existsSync(path.join(lib, a.id, "original.epub"))).toBe(true);
  });

  it("连续保存阅读进度始终完整且不遗留 candidate", async () => {
    const bookDir = await tempDir();
    for (let chapterIndex = 0; chapterIndex < 12; chapterIndex++) {
      await saveReadingState(bookDir, {
          chapterIndex,
          scrollRatio: chapterIndex / 12,
          updatedAt: `2026-07-28T00:00:${String(chapterIndex).padStart(2, "0")}.000Z`,
      });
    }

    const state = await loadReadingState(bookDir);
    expect(state?.chapterIndex).toBe(11);
    expect(state?.scrollRatio).toBe(11 / 12);
    expect((await fs.readdir(bookDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe.skipIf(!hasSample)("书库 —— 「下次接着看，重点还在」", () => {
  it("打开书能列出全部章节，每章都有标题", async () => {
    const lib = await tempDir();
    const book = await openBook(SAMPLE_EPUB, lib);

    expect(book.reused).toBe(false);
    expect(book.chapters).toHaveLength(178);
    expect(book.epubVersion).toBe("2.0");
    expect(book.title).toContain("Java并发编程的艺术");

    // 每一章都得有个能显示的名字——空标题会让用户以为那节读不了
    expect(book.chapters.every((c) => c.label.trim().length > 0)).toBe(true);
    // 章节路径必须落在 workspace 内
    for (const c of book.chapters.slice(0, 5)) {
      expect(existsSync(path.join(book.root, c.path))).toBe(true);
    }

    const withRealLabel = book.chapters.filter((c) => !/^第 \d+ 节$/.test(c.label));
    console.log(`  ✓ ${book.chapters.length} 章，其中 ${withRealLabel.length} 章取到了真实标题`);
    expect(withRealLabel.length).toBeGreaterThan(50);
  });

  it("★ 划完重点关掉，再打开同一本书 —— 重点原样还在", async () => {
    const lib = await tempDir();

    const first = await openBook(SAMPLE_EPUB, lib);
    const target = first.chapters.find((c) => c.index === 30)!;
    await markChapter(first.root, target.path, "keep-me", "这段面试常问");

    // 第二次打开 = 用户下次启动应用
    const second = await openBook(SAMPLE_EPUB, lib);

    expect(second.reused).toBe(true); // 认出来了，没有重新解包
    expect(second.id).toBe(first.id);
    expect(second.root).toBe(first.root);

    const xhtml = await fs.readFile(path.join(second.root, target.path), "utf8");
    expect(xhtml).toContain('data-hl="keep-me"');
    expect(xhtml).toContain("这段面试常问");

    const { annotations, warnings } = await rebuildFromWorkspace(second.root, second.opfPath);
    expect(warnings).toEqual([]);
    expect(annotations).toHaveLength(1);
    expect(annotations[0]!.body?.value).toBe("这段面试常问");
  });

  it("★ 换个文件名的同一本书，也认得出来，不会另起炉灶", async () => {
    const lib = await tempDir();
    const first = await openBook(SAMPLE_EPUB, lib);
    await markChapter(first.root, first.chapters[30]!.path, "same-book", "改名也认得");

    // 复制成完全不同的文件名——指纹算的是内容，不是文件名
    const copyDir = await tempDir();
    const renamed = path.join(copyDir, "随便什么名字.epub");
    await fs.copyFile(SAMPLE_EPUB, renamed);

    const second = await openBook(renamed, lib);
    expect(second.id).toBe(first.id);
    expect(second.reused).toBe(true);

    const { annotations } = await rebuildFromWorkspace(second.root, second.opfPath);
    expect(annotations[0]!.body?.value).toBe("改名也认得");

    // 书库里只应该有一本书，不能因为改名多出一份
    const dirs = (await fs.readdir(lib, { withFileTypes: true })).filter((d) => d.isDirectory());
    expect(dirs).toHaveLength(1);
  });

  it("多章各划一处，全书索引汇总正确", async () => {
    const lib = await tempDir();
    const book = await openBook(SAMPLE_EPUB, lib);

    const targets = [20, 40, 60].map((i) => book.chapters[i]!);
    for (const [n, ch] of targets.entries()) {
      await markChapter(book.root, ch.path, `multi-${n}`, `第 ${n + 1} 条`);
    }

    const { annotations, warnings } = await rebuildFromWorkspace(book.root, book.opfPath);
    expect(warnings).toEqual([]);
    expect(annotations).toHaveLength(3);
    expect(annotations.map((a) => a.chapter).sort()).toEqual(targets.map((t) => t.href).sort());
    expect(annotations.every((a) => a.body)).toBe(true);
  });

  it("原书副本必须留着且不被改动", async () => {
    const lib = await tempDir();
    const book = await openBook(SAMPLE_EPUB, lib);
    await markChapter(book.root, book.chapters[30]!.path, "x", "改工作副本");

    const original = path.join(book.bookDir, "original.epub");
    expect(existsSync(original)).toBe(true);

    const a = await fs.readFile(SAMPLE_EPUB);
    const b = await fs.readFile(original);
    expect(b.equals(a)).toBe(true); // 逐字节相同 —— 原书是保命用的，绝不能动
  });

  it("阅读进度存得住、读得回", async () => {
    const lib = await tempDir();
    const book = await openBook(SAMPLE_EPUB, lib);

    expect(await loadReadingState(book.bookDir)).toBeNull();
    await saveReadingState(book.bookDir, {
      chapterIndex: 42,
      scrollRatio: 0.63,
      updatedAt: "2026-07-27T00:00:00.000Z",
    });

    const state = await loadReadingState(book.bookDir);
    expect(state?.chapterIndex).toBe(42);
    expect(state?.scrollRatio).toBeCloseTo(0.63);
  });

  it("listShelf 只列出真正导入完成的书", async () => {
    const lib = await tempDir();
    expect(await listShelf(lib)).toEqual([]);

    const book = await openBook(SAMPLE_EPUB, lib);
    // 没有 index.json 的目录（导入中途失败的残骸）不该出现在书架上
    expect(await listShelf(lib)).toEqual([]);

    await fs.writeFile(
      path.join(book.bookDir, "index.json"),
      JSON.stringify({
        version: 1,
        book: {
          title: "Java并发编程的艺术",
          creator: "方腾飞",
          epubVersion: "2.0",
          contentHash: "a".repeat(64),
          spineCount: 100,
          textLength: 50000,
        },
        annotations: [{ id: "g1" }, { id: "g2" }],
      }),
      "utf8",
    );
    await saveReadingState(book.bookDir, {
      chapterIndex: 25,
      scrollRatio: 0.5,
      updatedAt: "2026-07-29T09:17:09.002Z",
    });

    const shelf = await listShelf(lib);
    expect(shelf).toHaveLength(1);
    const item = shelf[0]!;
    expect(item.title).toContain("Java并发编程的艺术");
    expect(item.spineCount).toBe(100);
    expect(item.annotationCount).toBe(2);
    expect(item.chapterIndex).toBe(25);
    expect(item.scrollRatio).toBeCloseTo(0.5);
    expect(item.lastReadAt).toBe("2026-07-29T09:17:09.002Z");
    // (25 + 0.5) / 100
    expect(shelfProgress(item)).toBeCloseTo(0.255);
  });
});

// ---------------------------------------------------------------------------
// 书架：进度计算与同名书分组（纯函数，不碰磁盘）
// ---------------------------------------------------------------------------

function shelfItem(over: Partial<Parameters<typeof groupShelf>[0][number]> = {}) {
  return {
    id: "0".repeat(16),
    title: "书",
    creator: "作者",
    epubVersion: "3.0",
    contentHash: "a".repeat(64),
    spineCount: 100,
    textLength: 50_000,
    annotationCount: 0,
    chapterIndex: 0,
    scrollRatio: 0,
    lastReadAt: null as string | null,
    ...over,
  };
}

describe("deleteBook —— 删书", () => {
  /**
   * 让一本刚导入的书出现在书架上。
   *
   * `openBook` 只负责解包与建 workspace，**不写 index.json**——那是主进程
   * `openAndRemember` 的事。而 `listShelf` 正是以 index.json 为「导入完成」的标志。
   */
  async function publish(bookDir: string, fingerprint: BookMeta["fingerprint"]): Promise<void> {
    await saveStore(path.join(bookDir, "index.json"), {
      version: 1,
      book: fingerprint,
      annotations: [],
      updatedAt: "",
    });
  }

  /** 建一个有两本书的书库，返回 [lib, 甲, 乙] */
  async function twoBooks(): Promise<[string, string, string]> {
    const lib = await tempDir();
    const a = await openBook(await syntheticBook({ opfPath: "OEBPS/content.opf", chapterPath: "OEBPS/Text/ch.xhtml" }), lib);
    const b = await openBook(
      await syntheticBook({ opfPath: "OPS/package.opf", chapterPath: "OPS/ch.xhtml", text: "另一本书的正文".repeat(30) }),
      lib,
    );
    expect(a.id).not.toBe(b.id); // 前提：确实是两本不同的书
    await publish(a.bookDir, a.fingerprint);
    await publish(b.bookDir, b.fingerprint);
    return [lib, a.id, b.id];
  }

  it("删掉指定的书，另一本一根汗毛都不动", async () => {
    const [lib, keep, drop] = await twoBooks();
    const before = await fs.readdir(path.join(lib, keep));

    expect(await deleteBook(lib, drop)).toBe(true);

    expect(existsSync(path.join(lib, drop))).toBe(false);
    expect(existsSync(path.join(lib, keep))).toBe(true);
    expect(await fs.readdir(path.join(lib, keep))).toEqual(before);
  });

  it("删完之后书架上就没它了", async () => {
    const [lib, keep, drop] = await twoBooks();
    expect((await listShelf(lib)).map((i) => i.id).sort()).toEqual([keep, drop].sort());

    await deleteBook(lib, drop);
    expect((await listShelf(lib)).map((i) => i.id)).toEqual([keep]);
  });

  it("书本来就不在 → 返回 false，不抛错（目标已达成）", async () => {
    const lib = await tempDir();
    expect(await deleteBook(lib, "0123456789abcdef")).toBe(false);
  });

  it("不留下 .trash-* 残骸", async () => {
    const [lib, , drop] = await twoBooks();
    await deleteBook(lib, drop);
    expect((await fs.readdir(lib)).filter((n) => n.startsWith(".trash-"))).toEqual([]);
  });

  it("★ 越出书库范围的 bookId 一律拒绝——这个函数的后果是递归删除", async () => {
    const lib = await tempDir();
    const outside = await tempDir();
    await fs.writeFile(path.join(outside, "keep.txt"), "别动我", "utf8");

    for (const evil of ["..", ".", "../" + path.basename(outside), "a/b", "a\\b", ""]) {
      await expect(deleteBook(lib, evil)).rejects.toThrow();
    }
    // 反证：上面那些真要是漏过去了，这个文件早没了
    expect(existsSync(path.join(outside, "keep.txt"))).toBe(true);
  });

  it("★ 绝对路径当 bookId 同样拒绝", async () => {
    const lib = await tempDir();
    const outside = await tempDir();
    await fs.writeFile(path.join(outside, "keep.txt"), "别动我", "utf8");

    await expect(deleteBook(lib, outside)).rejects.toThrow();
    expect(existsSync(path.join(outside, "keep.txt"))).toBe(true);
  });
});

describe("★ 删除之后不许复活", () => {
  // 这一组钉的是「为什么必须靠主进程的 opened 摘除来挡迟到写入，
  // 而不能指望文件层自我保护」——两个写入函数的行为**是相反的**。

  it("saveReadingState 会失败（它不自建目录）", async () => {
    const lib = await tempDir();
    const book = await openBook(
      await syntheticBook({ opfPath: "OEBPS/content.opf", chapterPath: "OEBPS/Text/ch.xhtml" }),
      lib,
    );
    const bookDir = path.join(lib, book.id);
    await deleteBook(lib, book.id);

    await expect(
      saveReadingState(bookDir, { chapterIndex: 0, scrollRatio: 0, updatedAt: new Date().toISOString() }),
    ).rejects.toThrow();
    expect(existsSync(bookDir)).toBe(false);
  });

  it("★ 但 saveStore **会**把目录重新建出来——所以挡必须挡在上游", async () => {
    // saveStore 里有 fs.mkdir(dir, { recursive: true })。一笔迟到的索引写入
    // 足以让书架上冒出一本只有半个 index.json 的幽灵书。
    // main/index.ts 的 `book:delete` 因此必须**同步**把书从 opened 摘掉、
    // 且先于 runBookExclusive 排队。这条测试就是那行注释的证据。
    const lib = await tempDir();
    const book = await openBook(
      await syntheticBook({ opfPath: "OEBPS/content.opf", chapterPath: "OEBPS/Text/ch.xhtml" }),
      lib,
    );
    const bookDir = path.join(lib, book.id);
    await deleteBook(lib, book.id);
    expect(existsSync(bookDir)).toBe(false);

    await saveStore(path.join(bookDir, "index.json"), {
      version: 1,
      book: book.fingerprint,
      annotations: [],
      updatedAt: "",
    });

    expect(existsSync(bookDir)).toBe(true); // ← 目录真的被重建了
    expect((await listShelf(lib)).map((i) => i.id)).toEqual([book.id]); // ← 幽灵书上架了
  });
});

describe("sweepLibraryResidue —— 启动清扫", () => {
  it("清掉 .trash-* 与 .import-*，正常书目录不动", async () => {
    const lib = await tempDir();
    const book = await openBook(
      await syntheticBook({ opfPath: "OEBPS/content.opf", chapterPath: "OEBPS/Text/ch.xhtml" }),
      lib,
    );

    await fs.mkdir(path.join(lib, ".trash-abc"), { recursive: true });
    await fs.writeFile(path.join(lib, ".trash-abc", "junk.txt"), "x", "utf8");
    await fs.mkdir(path.join(lib, ".import-def"), { recursive: true });

    // 让这本书对 listShelf 可见（openBook 不写 index.json，那是主进程的事）
    await saveStore(path.join(book.bookDir, "index.json"), {
      version: 1,
      book: book.fingerprint,
      annotations: [],
      updatedAt: "",
    });

    expect(await sweepLibraryResidue(lib)).toBe(2);
    expect(existsSync(path.join(lib, ".trash-abc"))).toBe(false);
    expect(existsSync(path.join(lib, ".import-def"))).toBe(false);
    expect(existsSync(path.join(lib, book.id))).toBe(true);
    expect((await listShelf(lib)).map((i) => i.id)).toEqual([book.id]);
  });

  it("没有残骸时返回 0；书库不存在也不抛错", async () => {
    const lib = await tempDir();
    expect(await sweepLibraryResidue(lib)).toBe(0);
    expect(await sweepLibraryResidue(path.join(lib, "根本没有这个目录"))).toBe(0);
  });
});

describe("shelfProgress —— 阅读进度", () => {
  it("没读过是 0", () => {
    expect(shelfProgress(shelfItem())).toBe(0);
  });

  it("章节 + 章内位置一起算", () => {
    expect(shelfProgress(shelfItem({ chapterIndex: 10, scrollRatio: 0 }))).toBeCloseTo(0.1);
    expect(shelfProgress(shelfItem({ chapterIndex: 10, scrollRatio: 1 }))).toBeCloseTo(0.11);
  });

  it("★ spineCount 为 0 时不能除出 NaN/Infinity", () => {
    const p = shelfProgress(shelfItem({ spineCount: 0, chapterIndex: 5 }));
    expect(Number.isFinite(p)).toBe(true);
    expect(p).toBe(0);
  });

  it("结果恒在 0~1，脏数据也不例外", () => {
    for (const bad of [-5, 999, Number.NaN, Number.POSITIVE_INFINITY]) {
      const p = shelfProgress(shelfItem({ chapterIndex: 99, scrollRatio: bad as number }));
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThanOrEqual(1);
    }
  });
});

describe("groupShelf —— 同名书堆叠", () => {
  it("同名同作者、篇幅相近的不同版本归为一组", () => {
    const a = shelfItem({ id: "a".repeat(16), contentHash: "1".repeat(64), spineCount: 178, textLength: 50_000, lastReadAt: "2026-07-29T10:00:00.000Z" });
    const b = shelfItem({ id: "b".repeat(16), contentHash: "2".repeat(64), spineCount: 179, textLength: 50_500, lastReadAt: "2026-07-28T10:00:00.000Z" });

    const groups = groupShelf([b, a]);
    expect(groups).toHaveLength(1);
    // 主条目是最近读过的那本
    expect(groups[0]!.primary.id).toBe(a.id);
    expect(groups[0]!.others.map((o) => o.id)).toEqual([b.id]);
  });

  it("真不同的书不会被并到一起", () => {
    const a = shelfItem({ id: "a".repeat(16), title: "Java 并发", contentHash: "1".repeat(64) });
    const b = shelfItem({ id: "b".repeat(16), title: "MySQL 实战", contentHash: "2".repeat(64) });
    expect(groupShelf([a, b])).toHaveLength(2);
  });

  it("篇幅差太多就不算同一本（同名但删减版）", () => {
    const a = shelfItem({ id: "a".repeat(16), contentHash: "1".repeat(64), textLength: 100_000 });
    const b = shelfItem({ id: "b".repeat(16), contentHash: "2".repeat(64), textLength: 30_000 });
    expect(groupShelf([a, b])).toHaveLength(2);
  });

  it("★ 标题为空时不能把两本无关的书并起来", () => {
    const a = shelfItem({ id: "a".repeat(16), title: "", creator: "", contentHash: "1".repeat(64) });
    const b = shelfItem({ id: "b".repeat(16), title: "", creator: "", contentHash: "2".repeat(64) });
    expect(groupShelf([a, b])).toHaveLength(2);
  });

  it("从没读过的沉底，读过的按时间降序", () => {
    const never = shelfItem({ id: "c".repeat(16), title: "从没读过", contentHash: "3".repeat(64) });
    const old = shelfItem({ id: "a".repeat(16), title: "旧", contentHash: "1".repeat(64), lastReadAt: "2026-07-01T00:00:00.000Z" });
    const fresh = shelfItem({ id: "b".repeat(16), title: "新", contentHash: "2".repeat(64), lastReadAt: "2026-07-29T00:00:00.000Z" });

    expect(groupShelf([never, old, fresh]).map((g) => g.primary.id)).toEqual([fresh.id, old.id, never.id]);
  });
});
