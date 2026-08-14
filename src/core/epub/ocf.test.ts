/**
 * OCF 解包/打包的往返测试。
 *
 * 打包一旦出错，产出的就是一本**打不开的书**——而且往往在阅读器里
 * 只表现为「无法导入」，不给任何原因。所以这里验两层：
 *
 *   1. **字节级**：OCF 对 mimetype 的三条硬规矩（位置/压缩方式/无 extra field）
 *   2. **内容级**：解包→打包→再解包，每个条目的 SHA-256 必须一致
 *
 * 注意不能拿「打包后的 zip 与原 zip 逐字节相同」当断言——
 * 压缩级别不同，字节必然不同。要比的是**解压后的内容**。
 */

import { describe, it, expect, afterAll } from "vitest";
import { promises as fs, existsSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import JSZip from "jszip";
import { SAMPLE_EPUB, hasSample } from "../../test/sample.js";
import {
  unpackEpub,
  packEpub,
  checkOcfHeader,
  parseContainerOpfPath,
  locateWorkspaceOpf,
  MIMETYPE,
} from "./ocf.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "note-tools-"));
  tempDirs.push(dir);
  return dir;
}

interface SyntheticOptions {
  mimetypeFirst?: boolean;
  mimetypeCompression?: "STORE" | "DEFLATE";
  mimetypeContent?: string;
  containerFullPath?: string;
  opfEntryPath?: string;
  chapterEntryPath?: string;
  chapterBody?: string;
  omitOpf?: boolean;
  extraEntries?: Array<[string, string]>;
  extraDirectories?: string[];
}

async function makeSyntheticEpub(opts: SyntheticOptions = {}): Promise<string> {
  const dir = await makeTempDir();
  const file = path.join(dir, "synthetic.epub");
  const zip = new JSZip();
  const opfEntryPath = opts.opfEntryPath ?? "OPS/package.opf";
  const chapterEntryPath = opts.chapterEntryPath ?? "OPS/ch.xhtml";
  const chapterHref = path.posix.relative(path.posix.dirname(opfEntryPath), chapterEntryPath);

  if (opts.mimetypeFirst === false) zip.file("before.txt", "故意放在 mimetype 前面");
  zip.file("mimetype", opts.mimetypeContent ?? MIMETYPE, {
    compression: opts.mimetypeCompression ?? "STORE",
  });
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?>
<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
  <rootfiles><rootfile full-path="${opts.containerFullPath ?? opfEntryPath}" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
  );
  if (!opts.omitOpf) {
    zip.file(
      opfEntryPath,
      `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>测试书</dc:title><dc:identifier>id</dc:identifier></metadata>
  <manifest><item id="ch" href="${chapterHref}" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="ch"/></spine>
</package>`,
    );
  }
  zip.file(
    chapterEntryPath,
    `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>${opts.chapterBody ?? "正文"}</p></body></html>`,
  );
  for (const [name, content] of opts.extraEntries ?? []) zip.file(name, content);
  for (const name of opts.extraDirectories ?? []) zip.folder(name);

  await fs.writeFile(
    file,
    await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }),
  );
  return file;
}

afterAll(async () => {
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

/** 把 epub 里所有条目摊成 `路径 → 内容 SHA-256` */
async function digestEntries(epubPath: string): Promise<Map<string, string>> {
  const zip = await JSZip.loadAsync(readFileSync(epubPath));
  const out = new Map<string, string>();
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const buf = await entry.async("nodebuffer");
    out.set(name, createHash("sha256").update(buf).digest("hex"));
  }
  return out;
}

// ---------------------------------------------------------------------------

describe("checkOcfHeader —— 字节级规矩", () => {
  it("灵敏度：第一个条目不是 mimetype 要被抓住", async () => {
    const zip = new JSZip();
    zip.file("OEBPS/first.xhtml", "<p/>");
    zip.file("mimetype", MIMETYPE, { compression: "STORE" });
    const buf = await zip.generateAsync({ type: "nodebuffer" });

    const r = checkOcfHeader(buf);
    expect(r.ok).toBe(false);
    expect(r.problems.join()).toContain("第一个条目");
  });

  it("灵敏度：mimetype 被压缩了要被抓住", async () => {
    const zip = new JSZip();
    // 故意用 DEFLATE——这是最容易犯、也最难自查的错
    zip.file("mimetype", MIMETYPE, { compression: "DEFLATE" });
    zip.file("OEBPS/x.xhtml", "<p/>");
    const buf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });

    const r = checkOcfHeader(buf);
    expect(r.ok).toBe(false);
    expect(r.problems.join()).toContain("STORED");
  });

  it("灵敏度：mimetype 内容不对要被抓住", async () => {
    const zip = new JSZip();
    zip.file("mimetype", "application/zip", { compression: "STORE" });
    const buf = await zip.generateAsync({ type: "nodebuffer" });

    const r = checkOcfHeader(buf);
    expect(r.ok).toBe(false);
    expect(r.problems.join()).toMatch(/mimetype (?:内容|.*大小)/);
  });

  it("不是 zip 的文件直接判否，不能崩", () => {
    expect(checkOcfHeader(Buffer.from("hello world, not a zip at all")).ok).toBe(false);
    expect(checkOcfHeader(Buffer.alloc(0)).ok).toBe(false);
  });

  it("声明大小、flag 或边界造假时不能误报合法", async () => {
    const zip = new JSZip();
    zip.file("mimetype", MIMETYPE, { compression: "STORE" });
    const valid = await zip.generateAsync({ type: "nodebuffer" });

    const badSize = Buffer.from(valid);
    badSize.writeUInt32LE(0, 18);
    badSize.writeUInt32LE(0, 22);
    expect(checkOcfHeader(badSize).ok).toBe(false);

    const encrypted = Buffer.from(valid);
    encrypted.writeUInt16LE(encrypted.readUInt16LE(6) | 0x0001, 6);
    expect(checkOcfHeader(encrypted).ok).toBe(false);

    expect(checkOcfHeader(valid.subarray(0, 35)).ok).toBe(false);
  });
});

describe("unpackEpub —— synthetic 安全边界", () => {
  it("合法最小 EPUB 能解包，且 container full-path 只解码一次", async () => {
    const epub = await makeSyntheticEpub({
      containerFullPath: "OPS/My%20Book.opf",
      opfEntryPath: "OPS/My Book.opf",
      chapterEntryPath: "OPS/ch.xhtml",
    });
    const dest = await makeTempDir();

    const result = await unpackEpub(epub, dest);

    expect(result.opfPath).toBe("OPS/My Book.opf");
    expect(result.entries).toContain("OPS/My Book.opf");
    expect(await fs.readFile(path.join(dest, "OPS", "My Book.opf"), "utf8")).toContain(
      "<package",
    );
  });

  it.each([
    { mimetypeFirst: false, label: "mimetype 不是首条" },
    { mimetypeCompression: "DEFLATE" as const, label: "mimetype 被压缩" },
  ])("unpack 自身拒绝不合法 OCF header：$label", async (options) => {
    const epub = await makeSyntheticEpub(options);
    await expect(unpackEpub(epub, await makeTempDir())).rejects.toThrow(/OCF 头部/);
  });

  it.each([
    "../escape.xhtml",
    "..\\escape.xhtml",
    "a\\..\\escape.xhtml",
    "/absolute.xhtml",
    "C:/absolute.xhtml",
    "\\\\server\\share\\escape.xhtml",
  ])("写盘前拒绝危险 ZIP entry：%s", async (entryName) => {
    const epub = await makeSyntheticEpub({ extraEntries: [[entryName, "不该落盘"]] });
    const sandbox = await makeTempDir();
    const dest = path.join(sandbox, "workspace");
    await fs.mkdir(dest);

    await expect(unpackEpub(epub, dest)).rejects.toThrow(/ZIP entry/);
    expect(await fs.readdir(dest)).toEqual([]);
    expect(await fs.readdir(sandbox)).toEqual(["workspace"]);
  });

  it.each([
    "../package.opf",
    "/OPS/package.opf",
    "C:/OPS/package.opf",
    "OPS/%2Fpackage.opf",
    "OPS/%5Cpackage.opf",
    "OPS/%ZZpackage.opf",
  ])("写盘前拒绝危险 container full-path：%s", async (fullPath) => {
    const epub = await makeSyntheticEpub({ containerFullPath: fullPath });
    const dest = await makeTempDir();

    await expect(unpackEpub(epub, dest)).rejects.toThrow();
    expect(await fs.readdir(dest)).toEqual([]);
  });

  it("container 指向不存在的 OPF 时不写任何 entry", async () => {
    const epub = await makeSyntheticEpub({
      containerFullPath: "OPS/missing.opf",
      omitOpf: true,
    });
    const dest = await makeTempDir();

    await expect(unpackEpub(epub, dest)).rejects.toThrow(/不存在的 OPF/);
    expect(await fs.readdir(dest)).toEqual([]);
  });

  it.each([
    { extraEntries: [["Text/A.xhtml", "a"], ["text/a.xhtml", "b"]] as Array<[string, string]> },
    { extraEntries: [["Text", "a"], ["text/ch.xhtml", "b"]] as Array<[string, string]> },
  ])("拒绝跨平台路径碰撞：$extraEntries", async ({ extraEntries }) => {
    const epub = await makeSyntheticEpub({ extraEntries });
    const dest = await makeTempDir();

    await expect(unpackEpub(epub, dest)).rejects.toThrow(/碰撞|层级冲突/);
    expect(await fs.readdir(dest)).toEqual([]);
  });

  it("四类资源限额都在工作副本落盘前生效", async () => {
    const epub = await makeSyntheticEpub({ chapterBody: "x".repeat(4096) });
    const archiveBytes = (await fs.stat(epub)).size;
    const cases = [
      { limits: { maxArchiveBytes: archiveBytes - 1 }, message: /压缩包超出安全限额/ },
      { limits: { maxFileEntries: 3 }, message: /ZIP entry 数量超出安全限额/ },
      {
        limits: { maxEntryUncompressedBytes: 1024 },
        message: /entry .*超出安全限额/,
      },
      {
        limits: { maxEntryUncompressedBytes: 10_000, maxTotalUncompressedBytes: 100 },
        message: /解压后总大小超出安全限额/,
      },
    ];

    for (const testCase of cases) {
      const dest = await makeTempDir();
      await expect(unpackEpub(epub, dest, testCase)).rejects.toThrow(testCase.message);
      expect(await fs.readdir(dest)).toEqual([]);
    }
  });

  it("目录 entry 也计入总 entry 限额", async () => {
    const epub = await makeSyntheticEpub({
      extraDirectories: Array.from({ length: 12 }, (_, i) => `empty-${i}`),
    });
    const dest = await makeTempDir();

    await expect(
      unpackEpub(epub, dest, { limits: { maxFileEntries: 8 } }),
    ).rejects.toThrow(/ZIP entry 数量超出安全限额/);
    expect(await fs.readdir(dest)).toEqual([]);
  });

  it("后续 entry 因 EEXIST 失败时保留原文件，并回滚本次已解出的文件", async () => {
    const epub = await makeSyntheticEpub();
    const dest = await makeTempDir();
    const existing = path.join(dest, "OPS", "package.opf");
    await fs.mkdir(path.dirname(existing), { recursive: true });
    await fs.writeFile(existing, "用户原有内容", "utf8");

    await expect(unpackEpub(epub, dest)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(existing, "utf8")).toBe("用户原有内容");
    await expect(fs.access(path.join(dest, "mimetype"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      fs.access(path.join(dest, "META-INF", "container.xml")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("parseContainerOpfPath", () => {
  it("优先选择 package media-type 的 rootfile", () => {
    const xml = `<container><rootfiles>
      <rootfile full-path="preview.opf" media-type="other"/>
      <rootfile full-path="OPS/main.opf" media-type="application/oebps-package+xml"/>
    </rootfiles></container>`;
    expect(parseContainerOpfPath(xml)).toBe("OPS/main.opf");
  });

  it("能从已解包 workspace 的 container 重新定位 OPF", async () => {
    const epub = await makeSyntheticEpub({
      containerFullPath: "OPS/My%20Book.opf",
      opfEntryPath: "OPS/My Book.opf",
    });
    const workspace = await makeTempDir();
    await unpackEpub(epub, workspace);

    expect(await locateWorkspaceOpf(workspace)).toBe("OPS/My Book.opf");
  });
});

describe("packEpub —— 原子替换", () => {
  it("替换已有目标后仍是合法 EPUB，且不残留 temp", async () => {
    const epub = await makeSyntheticEpub();
    const workspace = await makeTempDir();
    const unpacked = await unpackEpub(epub, workspace);
    const outDir = await makeTempDir();
    const output = path.join(outDir, "book.epub");
    await fs.writeFile(output, "旧文件", "utf8");

    await packEpub(workspace, output, { entryOrder: unpacked.entries });

    const header = checkOcfHeader(await fs.readFile(output));
    expect(header.ok, header.problems.join("\n")).toBe(true);
    expect(await fs.readdir(outDir)).toEqual(["book.epub"]);
  });

  it("最终 rename 失败时会清理同目录 temp", async () => {
    const epub = await makeSyntheticEpub();
    const workspace = await makeTempDir();
    await unpackEpub(epub, workspace);
    const outDir = await makeTempDir();
    const output = path.join(outDir, "occupied");
    await fs.mkdir(output);

    await expect(packEpub(workspace, output)).rejects.toThrow();
    expect((await fs.readdir(outDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe.skipIf(!hasSample)("往返 —— 真书《Java并发编程的艺术》", () => {
  it("原书本身就应该通过字节级校验（先验校验器没冤枉好人）", () => {
    const r = checkOcfHeader(readFileSync(SAMPLE_EPUB));
    expect(r.ok, r.problems.join("\n")).toBe(true);
  });

  it("解包 → 打包 → 再解包：条目集合与每个条目的内容都必须一致", async () => {
    const workDir = await makeTempDir();
    const outDir = await makeTempDir();
    const outEpub = path.join(outDir, "roundtrip.epub");

    const unpacked = await unpackEpub(SAMPLE_EPUB, workDir);
    expect(unpacked.opfPath).toBe("OEBPS/content.opf");
    expect(unpacked.entries.length).toBeGreaterThan(300);

    await packEpub(workDir, outEpub, { entryOrder: unpacked.entries });

    const before = await digestEntries(SAMPLE_EPUB);
    const after = await digestEntries(outEpub);

    // 条目集合完全相同——一个不多，一个不少
    const missing = [...before.keys()].filter((k) => !after.has(k));
    const extra = [...after.keys()].filter((k) => !before.has(k));
    expect(missing, `打包后丢失的条目: ${missing.join(", ")}`).toEqual([]);
    expect(extra, `打包后多出的条目: ${extra.join(", ")}`).toEqual([]);

    // 每个条目的内容逐字节相同
    const changed = [...before.entries()].filter(([k, h]) => after.get(k) !== h).map(([k]) => k);
    expect(changed, `内容被改动的条目: ${changed.join(", ")}`).toEqual([]);

    console.log(`  ✓ ${before.size} 个条目往返一致`);
  });

  it("打包产物必须通过字节级 OCF 校验", async () => {
    const workDir = await makeTempDir();
    const outDir = await makeTempDir();
    const outEpub = path.join(outDir, "check.epub");

    const unpacked = await unpackEpub(SAMPLE_EPUB, workDir);
    await packEpub(workDir, outEpub, { entryOrder: unpacked.entries });

    const r = checkOcfHeader(await fs.readFile(outEpub));
    expect(r.ok, r.problems.join("\n")).toBe(true);
  });

  it("打包产物能被重新解析，OPF 路径与 spine 数量不变", async () => {
    const workDir = await makeTempDir();
    const outDir = await makeTempDir();
    const outEpub = path.join(outDir, "reparse.epub");

    const first = await unpackEpub(SAMPLE_EPUB, workDir);
    await packEpub(workDir, outEpub, { entryOrder: first.entries });

    const reDir = await makeTempDir();
    const second = await unpackEpub(outEpub, reDir);

    expect(second.opfPath).toBe(first.opfPath);
    expect(second.entries.sort()).toEqual(first.entries.sort());

    const opf = await fs.readFile(path.join(reDir, second.opfPath), "utf8");
    expect((opf.match(/<itemref\b/gi) ?? []).length).toBe(178);
  });

  it("新增文件不会被漏掉（导出时要往包里塞索引页和 CSS）", async () => {
    const workDir = await makeTempDir();
    const outDir = await makeTempDir();
    const outEpub = path.join(outDir, "added.epub");

    const unpacked = await unpackEpub(SAMPLE_EPUB, workDir);
    // 模拟导出：塞进两个原书没有的文件
    await fs.writeFile(path.join(workDir, "OEBPS", "highlights.xhtml"), "<html/>", "utf8");
    await fs.writeFile(path.join(workDir, "OEBPS", "nt-notes.css"), ".nt-hl{}", "utf8");

    // 故意用旧的 entryOrder——新文件不在里面，必须靠 stableOrder 兜住
    await packEpub(workDir, outEpub, { entryOrder: unpacked.entries });

    const after = await digestEntries(outEpub);
    expect(after.has("OEBPS/highlights.xhtml")).toBe(true);
    expect(after.has("OEBPS/nt-notes.css")).toBe(true);
    expect(checkOcfHeader(await fs.readFile(outEpub)).ok).toBe(true);
  });

  it("不是 EPUB 的 zip 要报错，而不是解出一堆垃圾", async () => {
    const dir = await makeTempDir();
    const fake = path.join(dir, "fake.epub");
    const zip = new JSZip();
    zip.file("readme.txt", "我不是 epub");
    await fs.writeFile(fake, await zip.generateAsync({ type: "nodebuffer" }));

    await expect(unpackEpub(fake, await makeTempDir())).rejects.toThrow(/mimetype/);
  });
});
