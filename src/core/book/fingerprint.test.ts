/**
 * 书籍指纹测试。
 *
 * 最要紧的一条是「划了高亮和批注之后指纹不能变」——
 * 这条一旦破，用户读到一半再打开，工具就认不出是同一本书，笔记全断链。
 */

import { describe, it, expect, afterAll } from "vitest";
import { promises as fs, existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { unpackEpub } from "../epub/ocf.js";
import { parseOpf, spineHrefs, resolveHref } from "../epub/opf.js";
import { parseXhtml, serializeXhtml } from "../epub/integrity.js";
import { applyHighlight, resolveOffset, allTextNodes } from "../annotate/highlight.js";
import { attachNote } from "../annotate/note.js";
import { fingerprintWorkspace, matchBooks } from "./fingerprint.js";
import { EpubPathError } from "../epub/paths.js";
import { createEpubFixture } from "../../test/fixtures/epub.js";

import { SAMPLE_EPUB, hasSample } from "../../test/sample.js";
const tempDirs: string[] = [];

async function workspace(): Promise<{ root: string; opfPath: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "note-tools-fp-"));
  tempDirs.push(dir);
  const { root, opfPath } = await unpackEpub(SAMPLE_EPUB, dir);
  return { root, opfPath };
}

afterAll(async () => {
  for (const d of tempDirs) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

async function syntheticWorkspace(href: string): Promise<{ root: string; opfPath: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "note-tools-fp-synthetic-"));
  tempDirs.push(root);
  const opfPath = "OPS/package.opf";
  await fs.mkdir(path.join(root, "OPS"), { recursive: true });
  await fs.writeFile(
    path.join(root, opfPath),
    `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>测试书</dc:title><dc:identifier>id</dc:identifier></metadata>
  <manifest><item id="ch" href="${href}" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="ch"/></spine>
</package>`,
    "utf8",
  );
  return { root, opfPath };
}

const PORTABLE_CHAPTERS = [
  {
    id: "intro",
    href: "Text/intro.xhtml",
    title: "第一章 · 指纹",
    body: `<h1>第一章 · 指纹</h1>
<p>${"稳定的正文需要跨越多个文本节点。".repeat(18)}<em>${"嵌套内容也属于正文。".repeat(8)}</em></p>`,
  },
  {
    id: "details",
    href: "Text/details.xhtml",
    title: "第二章 · 细节",
    body: `<h1>第二章 · 细节</h1><p>${"文件名和压缩方式不应改变书籍身份。".repeat(12)}</p>`,
  },
] as const;

async function fixtureWorkspace(fileName = "fingerprint.epub") {
  const fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), "note-tools-fp-fixture-"));
  tempDirs.push(fixtureDir);
  const fixture = await createEpubFixture(fixtureDir, {
    fileName,
    title: "可复现的指纹测试书",
    creator: "星霜雅筑",
    chapters: PORTABLE_CHAPTERS.map((chapter) => ({ ...chapter })),
  });
  const unpacked = await unpackFixture(fixture.epubPath);
  return { ...unpacked, fixture };
}

async function unpackFixture(epubPath: string): Promise<{ root: string; opfPath: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "note-tools-fp-workspace-"));
  tempDirs.push(dir);
  return unpackEpub(epubPath, dir);
}

describe("书籍指纹 —— 安全路径错误", () => {
  it("恶意 manifest href 不能被降级成缺章", async () => {
    const ws = await syntheticWorkspace("../../escape.xhtml");
    await expect(fingerprintWorkspace(ws.root, ws.opfPath)).rejects.toBeInstanceOf(EpubPathError);
  });

  it("真正缺失的章节仍参与 fingerprint 并标记 degraded", async () => {
    const ws = await syntheticWorkspace("missing.xhtml");
    const fingerprint = await fingerprintWorkspace(ws.root, ws.opfPath);
    expect(fingerprint.degraded).toBe(true);
    expect(fingerprint.spineCount).toBe(1);
  });
});

/** 挑一个正文够长的章节，在里面划一处高亮并挂批注 */
async function markSomething(root: string, opfPath: string, note?: string): Promise<string> {
  const opf = parseOpf(await fs.readFile(path.join(root, opfPath), "utf8"));
  for (const href of spineHrefs(opf)) {
    const abs = path.join(root, resolveHref(opfPath, href));
    const xhtml = await fs.readFile(abs, "utf8").catch(() => null);
    if (!xhtml) continue;

    const doc = parseXhtml(xhtml);
    const body = doc.getElementsByTagName("body")[0] as unknown as Element | undefined;
    if (!body) continue;
    const total = allTextNodes(body).reduce((n, t) => n + t.data.length, 0);
    if (total < 200) continue;

    applyHighlight(resolveOffset(body, 60), resolveOffset(body, 110), { groupId: "test1" });
    if (note) attachNote(body, "test1", note);
    await fs.writeFile(abs, serializeXhtml(doc), "utf8");
    return href;
  }
  throw new Error("样本书里找不到正文够长的章节");
}

describe("书籍指纹 —— 可复现 fixture 核心回归", () => {
  it("同一 EPUB 在不同 workspace 计算结果确定一致", async () => {
    const first = await fixtureWorkspace();
    const second = await unpackFixture(first.fixture.epubPath);

    const a = await fingerprintWorkspace(first.root, first.opfPath);
    const b = await fingerprintWorkspace(second.root, second.opfPath);

    expect(b).toEqual(a);
    expect(a.degraded).toBe(false);
    expect(a.spineCount).toBe(PORTABLE_CHAPTERS.length);
    expect(a.title).toBe("可复现的指纹测试书");
    expect(a.creator).toBe("星霜雅筑");
  });

  it("划高亮后 fingerprint 不变", async () => {
    const ws = await fixtureWorkspace();
    const before = await fingerprintWorkspace(ws.root, ws.opfPath);

    await markSomething(ws.root, ws.opfPath);

    expect(await fingerprintWorkspace(ws.root, ws.opfPath)).toEqual(before);
  });

  it("高亮附带批注后 fingerprint 与正文长度仍不变", async () => {
    const ws = await fixtureWorkspace();
    const before = await fingerprintWorkspace(ws.root, ws.opfPath);

    await markSomething(ws.root, ws.opfPath, "这段批注不属于原书正文");
    const after = await fingerprintWorkspace(ws.root, ws.opfPath);

    expect(after.contentHash).toBe(before.contentHash);
    expect(after.textLength).toBe(before.textLength);
    expect(after.id).toBe(before.id);
  });

  it("正文真实改动会改变 fingerprint", async () => {
    const ws = await fixtureWorkspace();
    const before = await fingerprintWorkspace(ws.root, ws.opfPath);
    const chapter = path.join(ws.root, ws.fixture.chapters[0]!.path);
    const xhtml = await fs.readFile(chapter, "utf8");
    await fs.writeFile(
      chapter,
      xhtml.replace("</body>", "<p>这是后来加入正文的新句子。</p></body>"),
      "utf8",
    );

    const after = await fingerprintWorkspace(ws.root, ws.opfPath);
    expect(after.contentHash).not.toBe(before.contentHash);
    expect(after.id).not.toBe(before.id);
  });

  it("缺失 spine 章节会改变 fingerprint 并标记 degraded", async () => {
    const ws = await fixtureWorkspace();
    const before = await fingerprintWorkspace(ws.root, ws.opfPath);
    await fs.rm(path.join(ws.root, ws.fixture.chapters[1]!.path));

    const after = await fingerprintWorkspace(ws.root, ws.opfPath);
    expect(after.contentHash).not.toBe(before.contentHash);
    expect(after.degraded).toBe(true);
  });

  it("同一本书仅修改 EPUB 文件名仍能精确 match", async () => {
    const original = await fixtureWorkspace("original-name.epub");
    const renamedPath = path.join(path.dirname(original.fixture.epubPath), "renamed-copy.epub");
    await fs.copyFile(original.fixture.epubPath, renamedPath);
    const renamed = await unpackFixture(renamedPath);

    const a = await fingerprintWorkspace(original.root, original.opfPath);
    const b = await fingerprintWorkspace(renamed.root, renamed.opfPath);
    expect(matchBooks(a, b)).toBe("same");
    expect(b.id).toBe(a.id);
  });
});

describe.skipIf(!hasSample)("书籍指纹", () => {
  it("同一本书算两次，结果一致", async () => {
    const a = await workspace();
    const b = await workspace();
    const fa = await fingerprintWorkspace(a.root, a.opfPath);
    const fb = await fingerprintWorkspace(b.root, b.opfPath);

    expect(fa.contentHash).toBe(fb.contentHash);
    expect(fa.degraded).toBe(false);
    expect(fa.spineCount).toBe(178);
    expect(fa.title).toContain("Java并发编程的艺术");
    console.log(`  ✓ book id = ${fa.id}, 正文 ${fa.textLength} 字, EPUB ${fa.epubVersion}`);
  });

  it("★ 划了高亮之后，指纹不变", async () => {
    const ws = await workspace();
    const before = await fingerprintWorkspace(ws.root, ws.opfPath);
    await markSomething(ws.root, ws.opfPath);
    const after = await fingerprintWorkspace(ws.root, ws.opfPath);

    expect(after.contentHash).toBe(before.contentHash);
  });

  it("★ 划了高亮**并写了批注**之后，指纹依然不变", async () => {
    const ws = await workspace();
    const before = await fingerprintWorkspace(ws.root, ws.opfPath);
    await markSomething(ws.root, ws.opfPath, "这段要背下来，面试常问");
    const after = await fingerprintWorkspace(ws.root, ws.opfPath);

    // 批注往正文塞了新文字，不剥离标记的话这里必挂
    expect(after.contentHash).toBe(before.contentHash);
    expect(after.textLength).toBe(before.textLength);
  });

  it("正文真被改动时，指纹必须变（否则指纹就是摆设）", async () => {
    const ws = await workspace();
    const before = await fingerprintWorkspace(ws.root, ws.opfPath);

    const opf = parseOpf(await fs.readFile(path.join(ws.root, ws.opfPath), "utf8"));
    const href = spineHrefs(opf).find((h) => h.endsWith(".html"))!;
    const abs = path.join(ws.root, resolveHref(ws.opfPath, href));
    const xhtml = await fs.readFile(abs, "utf8");
    await fs.writeFile(abs, xhtml.replace(/<\/body>/, "<p>偷偷加一句话</p></body>"), "utf8");

    const after = await fingerprintWorkspace(ws.root, ws.opfPath);
    expect(after.contentHash).not.toBe(before.contentHash);
  });

  it("缺章要被察觉，不能和完整版算出同一个指纹", async () => {
    const ws = await workspace();
    const before = await fingerprintWorkspace(ws.root, ws.opfPath);

    const opf = parseOpf(await fs.readFile(path.join(ws.root, ws.opfPath), "utf8"));
    const href = spineHrefs(opf)[5]!;
    await fs.rm(path.join(ws.root, resolveHref(ws.opfPath, href)));

    const after = await fingerprintWorkspace(ws.root, ws.opfPath);
    expect(after.contentHash).not.toBe(before.contentHash);
    expect(after.degraded).toBe(true);
  });

  it("dc:identifier 只作参考，不参与指纹", async () => {
    const ws = await workspace();
    const before = await fingerprintWorkspace(ws.root, ws.opfPath);

    const opfAbs = path.join(ws.root, ws.opfPath);
    const opfXml = await fs.readFile(opfAbs, "utf8");
    await fs.writeFile(
      opfAbs,
      opfXml.replace(/urn:uuid:[0-9a-f-]+/i, "urn:uuid:00000000-0000-0000-0000-000000000000"),
      "utf8",
    );

    const after = await fingerprintWorkspace(ws.root, ws.opfPath);
    expect(after.contentHash).toBe(before.contentHash);
    expect(after.declaredId).not.toBe(before.declaredId);
  });

  it("matchBooks 能区分同书 / 疑似同书 / 不同书", async () => {
    const ws = await workspace();
    const f = await fingerprintWorkspace(ws.root, ws.opfPath);

    expect(matchBooks(f, { ...f })).toBe("same");
    expect(
      matchBooks(f, { ...f, contentHash: "deadbeef", textLength: Math.floor(f.textLength * 0.95) }),
    ).toBe("likely-same-book");
    expect(matchBooks(f, { ...f, contentHash: "deadbeef", title: "另一本书", creator: "别人" })).toBe(
      "different",
    );
  });
});
