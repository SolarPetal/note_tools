import { afterEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BookMeta } from "../core/library/library.js";
import { loadStore } from "../core/annotate/store.js";
import {
  ChapterSaveRollbackError,
  saveChapterTransactional,
} from "./chapter-save.js";

const tempDirs: string[] = [];
const BEFORE = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body><p>正文保持不变</p></body></html>`;
const MARKED = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body><p>正文<span class="nt-hl" id="hl-g1" data-hl="g1">保持</span>不变</p></body></html>`;

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

async function fixture(): Promise<{ meta: BookMeta; chapterFile: string; indexFile: string }> {
  const bookDir = await fs.mkdtemp(path.join(os.tmpdir(), "note-tools-save-"));
  tempDirs.push(bookDir);
  const root = path.join(bookDir, "workspace");
  const ops = path.join(root, "OPS");
  await fs.mkdir(ops, { recursive: true });
  const chapterFile = path.join(ops, "ch.xhtml");
  await fs.writeFile(chapterFile, BEFORE, "utf8");
  await fs.writeFile(
    path.join(ops, "package.opf"),
    `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>测试书</dc:title><dc:identifier>id</dc:identifier></metadata>
  <manifest><item id="ch" href="ch.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="ch"/></spine>
</package>`,
    "utf8",
  );

  const meta: BookMeta = {
    id: "0123456789abcdef",
    title: "测试书",
    creator: "",
    epubVersion: "3.0",
    root,
    opfPath: "OPS/package.opf",
    bookDir,
    chapters: [{ href: "ch.xhtml", path: "OPS/ch.xhtml", label: "正文", index: 0 }],
    fingerprint: {
      id: "0123456789abcdef",
      contentHash: "0".repeat(64),
      title: "测试书",
      creator: "",
      declaredId: "id",
      epubVersion: "3.0",
      spineCount: 1,
      textLength: 6,
      degraded: false,
    },
    reused: false,
  };
  return { meta, chapterFile, indexFile: path.join(bookDir, "index.json") };
}

async function tempArtifacts(chapterFile: string): Promise<string[]> {
  return (await fs.readdir(path.dirname(chapterFile))).filter((name) => name.endsWith(".tmp"));
}

describe("saveChapterTransactional", () => {
  it("提交 XHTML 后重建并原子保存索引", async () => {
    const { meta, chapterFile, indexFile } = await fixture();

    const result = await saveChapterTransactional(meta, {
      chapterPath: "OPS/ch.xhtml",
      xhtml: MARKED,
    });

    expect(result.count).toBe(1);
    expect(result.annotations).toHaveLength(1);
    expect(result.annotations[0]?.id).toBe("g1");
    expect(result.warnings).toEqual([]);
    expect(await fs.readFile(chapterFile, "utf8")).toBe(MARKED);
    expect((await loadStore(indexFile))?.annotations.map((item) => item.id)).toEqual(["g1"]);
    expect(await tempArtifacts(chapterFile)).toEqual([]);
  });

  it("重建索引时保留同一标注的 created/color/modified 元数据", async () => {
    const { meta, indexFile } = await fixture();
    await fs.writeFile(
      indexFile,
      JSON.stringify(
        {
          version: 1,
          book: meta.fingerprint,
          annotations: [
            {
              id: "g1",
              anchorId: "old-anchor",
              chapter: "ch.xhtml",
              target: { source: "ch.xhtml", selector: [] },
              created: "2024-01-01T00:00:00.000Z",
              modified: "2025-01-01T00:00:00.000Z",
              color: "amber",
            },
          ],
          updatedAt: "2025-01-01T00:00:00.000Z",
        },
        null,
        2,
      ),
      "utf8",
    );

    const result = await saveChapterTransactional(meta, {
      chapterPath: "OPS/ch.xhtml",
      xhtml: MARKED,
    });

    expect(result.annotations[0]).toMatchObject({
      id: "g1",
      anchorId: "hl-g1",
      created: "2024-01-01T00:00:00.000Z",
      modified: "2025-01-01T00:00:00.000Z",
      color: "amber",
    });
  });

  it("章节路径必须命中 BookMeta 白名单", async () => {
    const { meta, chapterFile } = await fixture();
    await expect(
      saveChapterTransactional(meta, { chapterPath: "OPS/other.xhtml", xhtml: MARKED }),
    ).rejects.toThrow(/不属于这本书/);
    expect(await fs.readFile(chapterFile, "utf8")).toBe(BEFORE);
  });

  it("正文变化时在创建 candidate 前拒绝", async () => {
    const { meta, chapterFile } = await fixture();
    await expect(
      saveChapterTransactional(meta, {
        chapterPath: "OPS/ch.xhtml",
        xhtml: MARKED.replace("正文", "正文被改"),
      }),
    ).rejects.toThrow(/正文被改动/);
    expect(await fs.readFile(chapterFile, "utf8")).toBe(BEFORE);
    expect(await tempArtifacts(chapterFile)).toEqual([]);
  });

  it("替换 XHTML 后重建失败会恢复旧 XHTML", async () => {
    const { meta, chapterFile } = await fixture();
    meta.opfPath = "OPS/missing.opf";

    await expect(
      saveChapterTransactional(meta, { chapterPath: "OPS/ch.xhtml", xhtml: MARKED }),
    ).rejects.toThrow();
    expect(await fs.readFile(chapterFile, "utf8")).toBe(BEFORE);
    expect(await tempArtifacts(chapterFile)).toEqual([]);
  });

  it("索引提交失败会恢复旧 XHTML、保留旧索引并清理全部 candidate", async () => {
    const { meta, chapterFile, indexFile } = await fixture();
    const oldIndex = {
      version: 1,
      book: meta.fingerprint,
      annotations: [],
      updatedAt: "2026-07-28T00:00:00.000Z",
    };
    await fs.writeFile(indexFile, JSON.stringify(oldIndex, null, 2), "utf8");

    const realRename = fs.rename.bind(fs);
    let renameCount = 0;
    vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
      renameCount++;
      // ① chapter candidate -> chapter；② index candidate -> index（故意失败）；
      // ③ rollback candidate -> chapter。
      if (renameCount === 2) throw new Error("index replace blocked");
      await realRename(oldPath, newPath);
    });

    await expect(
      saveChapterTransactional(meta, { chapterPath: "OPS/ch.xhtml", xhtml: MARKED }),
    ).rejects.toThrow(/index replace blocked/);

    expect(await fs.readFile(chapterFile, "utf8")).toBe(BEFORE);
    expect(await fs.readFile(indexFile, "utf8")).toBe(JSON.stringify(oldIndex, null, 2));
    expect(await tempArtifacts(chapterFile)).toEqual([]);
    expect((await fs.readdir(meta.bookDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("回滚自身失败时返回包含两层原因的明确错误", async () => {
    const { meta, chapterFile } = await fixture();
    meta.opfPath = "OPS/missing.opf";
    const realRename = fs.rename.bind(fs);
    let renameCount = 0;
    vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
      renameCount++;
      if (renameCount === 2) throw new Error("rollback blocked");
      await realRename(oldPath, newPath);
    });

    let caught: unknown;
    try {
      await saveChapterTransactional(meta, { chapterPath: "OPS/ch.xhtml", xhtml: MARKED });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ChapterSaveRollbackError);
    expect((caught as Error).message).toContain("回滚失败");
    expect((caught as Error).message).toContain("rollback blocked");
    expect(await fs.readFile(chapterFile, "utf8")).toBe(MARKED);
    expect(await tempArtifacts(chapterFile)).toEqual([]);
  });
});
