/**
 * 摘录本导出测试。
 *
 * 摘录本是**从零建的一本新书**，所以这里的重点跟 export.test.ts 不同：
 * 那边验的是「upsert 进原书后没把原书弄坏」，这边验的是「造出来的这本书
 * 结构自洽、能被解析、目录跳得动」。
 */

import { createHash } from "node:crypto";
import { promises as fs, existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyHighlight, allTextNodes, resolveOffset } from "../annotate/highlight.js";
import { attachNote } from "../annotate/note.js";
import { checkOcfHeader, unpackEpub } from "../epub/ocf.js";
import { parseXhtml, serializeXhtml } from "../epub/integrity.js";
import { parseOpf, resolveHref } from "../epub/opf.js";
import { hlColorClass, HL_COLORS, type HlColor } from "../epub/marks.js";
import { flattenToc, hrefPath, parseNav, parseNcx } from "../epub/toc.js";
import {
  createEpubFixture,
  type EpubFixture,
  type EpubFixtureChapter,
  type EpubFixtureVersion,
} from "../../test/fixtures/epub.js";
import { exportExcerptEpub, EXCERPT_PACKAGE_DIR, EXCERPT_OPF_NAME } from "./excerpt.js";

const tempDirs: string[] = [];
const FIXED_NOW = (): Date => new Date("2026-08-01T00:00:00.000Z");

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

async function tempDir(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "note-tools-excerpt-test-"));
  tempDirs.push(directory);
  return directory;
}

function packageFile(root: string, packagePath: string): string {
  return path.join(root, ...packagePath.split("/"));
}

interface PreparedBook {
  fixture: EpubFixture;
  workspace: string;
  bookDir: string;
}

async function prepareBook(version: EpubFixtureVersion): Promise<PreparedBook> {
  const fixture = await createEpubFixture(await tempDir(), { version });
  const workspace = await tempDir();
  await unpackEpub(fixture.epubPath, workspace);
  const bookDir = await tempDir();
  await fs.copyFile(fixture.epubPath, path.join(bookDir, "original.epub"));
  return { fixture, workspace, bookDir };
}

/** 在某一章划一处重点，可带颜色与批注 */
async function markChapter(
  workspace: string,
  chapter: EpubFixtureChapter,
  needle: string,
  groupId: string,
  opts: { note?: string; color?: HlColor } = {},
): Promise<void> {
  const file = packageFile(workspace, chapter.path);
  const doc = parseXhtml(await fs.readFile(file, "utf8"));
  const body = doc.getElementsByTagName("body")[0] as unknown as Element;
  const text = allTextNodes(body).map((node) => node.data).join("");
  const start = text.indexOf(needle);
  if (start < 0) throw new Error(`fixture 章节中找不到待标注文字：${needle}`);
  applyHighlight(resolveOffset(body, start), resolveOffset(body, start + needle.length), {
    groupId,
    ...(opts.color ? { extraClass: hlColorClass(opts.color) } : {}),
  });
  if (opts.note !== undefined) attachNote(body, groupId, opts.note);
  await fs.writeFile(file, serializeXhtml(doc), "utf8");
}

async function runExport(
  book: PreparedBook,
  version: EpubFixtureVersion,
  fileName = "excerpt.epub",
): Promise<{ destination: string; result: Awaited<ReturnType<typeof exportExcerptEpub>> }> {
  const destination = path.join(await tempDir(), fileName);
  const result = await exportExcerptEpub({
    workspaceRoot: book.workspace,
    opfPath: book.fixture.opfPath,
    bookDir: book.bookDir,
    destination,
    bookId: "0123456789abcdef",
    title: "测试书",
    creator: "测试作者",
    version,
    now: FIXED_NOW,
  });
  return { destination, result };
}

interface Unpacked {
  root: string;
  opfPath: string;
  opf: ReturnType<typeof parseOpf>;
}

async function unpack(destination: string): Promise<Unpacked> {
  const root = await tempDir();
  const info = await unpackEpub(destination, root);
  const opf = parseOpf(await fs.readFile(packageFile(root, info.opfPath), "utf8"));
  return { root, opfPath: info.opfPath, opf };
}

async function digestFile(file: string): Promise<string> {
  return createHash("sha256").update(await fs.readFile(file)).digest("hex");
}

async function digestDirectory(root: string): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (directory: string, prefix = ""): Promise<void> => {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(absolute, relative);
      else if (entry.isFile()) {
        hash.update(relative);
        hash.update("\0");
        hash.update(await fs.readFile(absolute));
        hash.update("\0");
      }
    }
  };
  await walk(root);
  return hash.digest("hex");
}

// ---------------------------------------------------------------------------

describe.each<EpubFixtureVersion>(["2.0", "3.0"])("摘录本 —— EPUB %s", (version) => {
  it("产物是合法 OCF，且能被重新解析", async () => {
    const book = await prepareBook(version);
    await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g1");

    const { destination, result } = await runExport(book, version);

    const ocf = checkOcfHeader(await fs.readFile(destination));
    expect(ocf.ok, ocf.problems.join("\n")).toBe(true);

    const { opf } = await unpack(destination);
    expect(opf.version).toBe(version);
    expect(result.annotationCount).toBe(1);
    expect(result.chapterCount).toBe(1);
  });

  it("★ manifest / spine 与实际文件一一对应，没有悬空 idref", async () => {
    const book = await prepareBook(version);
    await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g1");
    await markChapter(book.workspace, book.fixture.chapters[1]!, "第二章", "g2");

    const { destination } = await runExport(book, version);
    const { root, opfPath, opf } = await unpack(destination);

    // manifest 里每个本地条目都得真的存在
    for (const item of opf.manifest) {
      if (item.remote) continue;
      expect(existsSync(packageFile(root, resolveHref(opfPath, item.href)))).toBe(true);
    }
    // spine 里每个 idref 都得能在 manifest 里找到
    const ids = new Set(opf.manifest.map((i) => i.id));
    for (const idref of opf.spine) expect(ids.has(idref)).toBe(true);
    expect(opf.spine.length).toBe(2);
  });

  it("★ 章节顺序跟随原书 spine，而不是标注的写入顺序", async () => {
    const book = await prepareBook(version);
    // 故意**倒着**标：先标第二章，再标第一章
    await markChapter(book.workspace, book.fixture.chapters[1]!, "第二章", "g2");
    await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g1");

    const { destination } = await runExport(book, version);
    const { root, opfPath, opf } = await unpack(destination);

    const titles: string[] = [];
    for (const idref of opf.spine) {
      const item = opf.manifest.find((i) => i.id === idref)!;
      const xhtml = await fs.readFile(packageFile(root, resolveHref(opfPath, item.href)), "utf8");
      titles.push(/<h1>([^<]*)<\/h1>/.exec(xhtml)?.[1] ?? "");
    }
    expect(titles).toEqual([
      book.fixture.chapters[0]!.title,
      book.fixture.chapters[1]!.title,
    ]);
  });

  it("目录条目与章节一一对应，href 都指向真实文件", async () => {
    const book = await prepareBook(version);
    await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g1");
    await markChapter(book.workspace, book.fixture.chapters[1]!, "第二章", "g2");

    const { destination } = await runExport(book, version);
    const { root, opfPath, opf } = await unpack(destination);

    const tocItem = version === "2.0"
      ? opf.manifest.find((i) => i.id === opf.ncxId)
      : opf.manifest.find((i) => i.id === opf.navId);
    expect(tocItem, "摘录本缺少 TOC manifest item").toBeTruthy();

    const tocPath = resolveHref(opfPath, tocItem!.href);
    const tocXml = await fs.readFile(packageFile(root, tocPath), "utf8");
    const entries = flattenToc(version === "2.0" ? parseNcx(tocXml) : parseNav(tocXml));

    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.label)).toEqual([
      book.fixture.chapters[0]!.title,
      book.fixture.chapters[1]!.title,
    ]);
    for (const entry of entries) {
      const target = resolveHref(tocPath, hrefPath(entry.href)!);
      expect(existsSync(packageFile(root, target))).toBe(true);
    }
  });

  it("★ 颜色写进引文；批注有就输出、没有就不留空段落", async () => {
    const book = await prepareBook(version);
    await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g1", {
      color: "sky",
      note: "这段要背下来",
    });
    await markChapter(book.workspace, book.fixture.chapters[1]!, "第二章", "g2");

    const { destination } = await runExport(book, version);
    const { root, opfPath, opf } = await unpack(destination);

    const chapterXhtml = async (index: number): Promise<string> => {
      const item = opf.manifest.find((i) => i.id === opf.spine[index])!;
      return fs.readFile(packageFile(root, resolveHref(opfPath, item.href)), "utf8");
    };

    const first = await chapterXhtml(0);
    expect(first).toContain(`class="nt-hl ${hlColorClass("sky")}"`);
    expect(first).toContain("这段要背下来");
    expect(first).toContain("nt-x-note");

    const second = await chapterXhtml(1);
    expect(second).toContain('class="nt-hl"'); // 没上色 → 不带颜色 token
    expect(second).not.toContain("nt-x-note"); // 没批注 → 不留空段落
  });

  it("样式表里四色齐全", async () => {
    const book = await prepareBook(version);
    await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g1");

    const { destination } = await runExport(book, version);
    const { root, opfPath, opf } = await unpack(destination);
    const cssItem = opf.manifest.find((i) => i.mediaType === "text/css")!;
    const css = await fs.readFile(packageFile(root, resolveHref(opfPath, cssItem.href)), "utf8");

    for (const color of HL_COLORS) {
      expect(css).toContain(`.nt-hl.${hlColorClass(color)}`);
    }
  });

  it("★ 原 workspace 与 original.epub 一个字节都不动", async () => {
    const book = await prepareBook(version);
    await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g1");

    const workspaceBefore = await digestDirectory(book.workspace);
    const originalBefore = await digestFile(path.join(book.bookDir, "original.epub"));

    await runExport(book, version);

    expect(await digestDirectory(book.workspace)).toBe(workspaceBefore);
    expect(await digestFile(path.join(book.bookDir, "original.epub"))).toBe(originalBefore);
  });

  it("幂等：注入固定时钟后，同样输入两次产出字节相同", async () => {
    const book = await prepareBook(version);
    await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g1", {
      color: "mint",
      note: "批注",
    });

    const first = await runExport(book, version, "a.epub");
    const second = await runExport(book, version, "b.epub");
    expect(await digestFile(first.destination)).toBe(await digestFile(second.destination));
  });
});

// ---------------------------------------------------------------------------

describe("摘录本 —— 拒绝与防护", () => {
  it("★ 一处重点都没有 → 拒绝导出，且不留下任何文件", async () => {
    // 产出一本空书对用户毫无意义，而且 EPUB 的 spine 不允许为空——
    // 那本身就是不合法的 EPUB，不如当场说清楚
    const book = await prepareBook("3.0");
    const destination = path.join(await tempDir(), "empty.epub");

    await expect(
      exportExcerptEpub({
        workspaceRoot: book.workspace,
        opfPath: book.fixture.opfPath,
        bookDir: book.bookDir,
        destination,
        bookId: "0123456789abcdef",
        title: "测试书",
        creator: "",
        version: "3.0",
        now: FIXED_NOW,
      }),
    ).rejects.toThrow(/还没有重点/);

    expect(existsSync(destination)).toBe(false);
  });

  it("★ 脏 color 不得拼进 class", async () => {
    // annotation.color 来自持久化的 index.json，可能被外部改过。
    // 这里直接往 XHTML 里塞一个非法颜色 token，确认它不会原样进导出物。
    const book = await prepareBook("3.0");
    const chapter = book.fixture.chapters[0]!;
    const file = packageFile(book.workspace, chapter.path);
    const doc = parseXhtml(await fs.readFile(file, "utf8"));
    const body = doc.getElementsByTagName("body")[0] as unknown as Element;
    const text = allTextNodes(body).map((n) => n.data).join("");
    const start = text.indexOf("你好，世界");
    applyHighlight(resolveOffset(body, start), resolveOffset(body, start + 5), {
      groupId: "g1",
      extraClass: "nt-hl-chartreuse",
    });
    await fs.writeFile(file, serializeXhtml(doc), "utf8");

    const { destination } = await runExport(book, "3.0");
    const { root, opfPath, opf } = await unpack(destination);
    const item = opf.manifest.find((i) => i.id === opf.spine[0])!;
    const xhtml = await fs.readFile(packageFile(root, resolveHref(opfPath, item.href)), "utf8");

    expect(xhtml).not.toContain("chartreuse");
    expect(xhtml).toContain('class="nt-hl"'); // 退回无色，而不是报错
  });

  it("★ 拒绝写进 workspace，也拒绝覆盖 original.epub", async () => {
    // 这道闸与「导出带标注的 EPUB」共用同一份实现（shared.ts），
    // 这里确认它在摘录本这条新路径上同样生效
    const book = await prepareBook("3.0");
    await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g1");

    const base = {
      workspaceRoot: book.workspace,
      opfPath: book.fixture.opfPath,
      bookDir: book.bookDir,
      bookId: "0123456789abcdef",
      title: "测试书",
      creator: "测试作者",
      version: "3.0" as const,
      now: FIXED_NOW,
    };

    await expect(
      exportExcerptEpub({ ...base, destination: path.join(book.workspace, "x.epub") }),
    ).rejects.toThrow(/workspace/);

    await expect(
      exportExcerptEpub({ ...base, destination: path.join(book.bookDir, "original.epub") }),
    ).rejects.toThrow(/original\.epub/);
  });

  it("作者为空时不写空的 dc:creator", async () => {
    const book = await prepareBook("3.0");
    await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g1");
    const destination = path.join(await tempDir(), "no-creator.epub");
    await exportExcerptEpub({
      workspaceRoot: book.workspace,
      opfPath: book.fixture.opfPath,
      bookDir: book.bookDir,
      destination,
      bookId: "0123456789abcdef",
      title: "测试书",
      creator: "   ",
      version: "3.0",
      now: FIXED_NOW,
    });

    const { root, opfPath } = await unpack(destination);
    const opfXml = await fs.readFile(packageFile(root, opfPath), "utf8");
    expect(opfXml).not.toContain("dc:creator");
    expect(opfXml).toContain("测试书 · 我的重点");
    expect(opfXml).toContain("urn:note-tools:excerpt:0123456789abcdef");
  });

  it("EPUB 2 不写 dcterms:modified（那是 EPUB 3 的东西）", async () => {
    const book = await prepareBook("2.0");
    await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g1");
    const { destination } = await runExport(book, "2.0");
    const { root, opfPath } = await unpack(destination);
    const opfXml = await fs.readFile(packageFile(root, opfPath), "utf8");

    expect(opfXml).not.toContain("dcterms:modified");
    expect(opfXml).toContain('toc="ncx"');
  });

  it("摘录本的 OPF 落在约定位置", async () => {
    const book = await prepareBook("3.0");
    await markChapter(book.workspace, book.fixture.chapters[0]!, "你好，世界", "g1");
    const { destination } = await runExport(book, "3.0");
    const { opfPath } = await unpack(destination);
    expect(opfPath).toBe(`${EXCERPT_PACKAGE_DIR}/${EXCERPT_OPF_NAME}`);
  });
});
