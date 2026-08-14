import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import JSZip from "jszip";
import { checkOcfHeader, unpackEpub } from "../../core/epub/ocf.js";
import { parseOpf, spineHrefs } from "../../core/epub/opf.js";
import { flattenToc, parseNav, parseNcx } from "../../core/epub/toc.js";
import { createEpubFixture, type EpubFixtureVersion } from "./epub.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

async function tempDir(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "note-tools-epub-fixture-"));
  tempDirs.push(directory);
  return directory;
}

function workspacePath(root: string, packagePath: string): string {
  return path.join(root, ...packagePath.split("/"));
}

function sha256(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

describe("createEpubFixture", () => {
  it("生成符合 OCF 头部约束且 entry 顺序固定的 EPUB", async () => {
    const fixture = await createEpubFixture(await tempDir());
    const archive = await fs.readFile(fixture.epubPath);
    const header = checkOcfHeader(archive);

    expect(header.ok, header.problems.join("\n")).toBe(true);
    expect(archive.readUInt16LE(8)).toBe(0);
    const nameLength = archive.readUInt16LE(26);
    expect(archive.subarray(30, 30 + nameLength).toString("ascii")).toBe("mimetype");

    const zip = await JSZip.loadAsync(archive);
    expect(Object.keys(zip.files)).toEqual([
      "mimetype",
      "META-INF/container.xml",
      fixture.opfPath,
      fixture.tocPath,
      ...fixture.chapters.map((chapter) => chapter.path),
    ]);
  });

  it("相同 options 重复生成时 SHA-256 完全一致", async () => {
    const options = {
      version: "3.0" as const,
      title: "可复现 & 可定制",
      creator: "测试作者",
      identifier: "urn:test:deterministic",
      fileName: "custom.epub",
      opfPath: "Book/package.opf",
      chapters: [
        {
          id: "intro",
          href: "Text/intro.xhtml",
          title: "引言",
          body: "<h1>引言</h1><p>raw XHTML body</p>",
        },
      ],
    };
    const first = await createEpubFixture(await tempDir(), options);
    const second = await createEpubFixture(await tempDir(), options);

    expect(path.basename(first.epubPath)).toBe("custom.epub");
    expect(first.opfPath).toBe("Book/package.opf");
    expect(first.chapters[0]).toMatchObject({
      id: "intro",
      href: "Text/intro.xhtml",
      path: "Book/Text/intro.xhtml",
      title: "引言",
      body: "<h1>引言</h1><p>raw XHTML body</p>",
    });
    expect(sha256(await fs.readFile(first.epubPath))).toBe(
      sha256(await fs.readFile(second.epubPath)),
    );
  });

  it.each<EpubFixtureVersion>(["2.0", "3.0"])(
    "EPUB %s 可解包，并能正确解析 OPF、spine 与 TOC",
    async (version) => {
      const fixture = await createEpubFixture(await tempDir(), {
        version,
        title: `Fixture ${version}`,
        creator: "星霜作者",
        identifier: `urn:test:${version}`,
      });
      const workspace = await tempDir();
      const unpacked = await unpackEpub(fixture.epubPath, workspace);
      const opf = parseOpf(await fs.readFile(workspacePath(workspace, fixture.opfPath), "utf8"));
      const tocText = await fs.readFile(workspacePath(workspace, fixture.tocPath), "utf8");
      const toc = flattenToc(version === "2.0" ? parseNcx(tocText) : parseNav(tocText));

      expect(unpacked.opfPath).toBe(fixture.opfPath);
      expect(opf).toMatchObject({
        version,
        title: `Fixture ${version}`,
        creator: "星霜作者",
        identifier: `urn:test:${version}`,
      });
      expect(spineHrefs(opf)).toEqual(fixture.chapters.map((chapter) => chapter.href));
      expect(version === "2.0" ? opf.ncxId : opf.navId).toBe(version === "2.0" ? "ncx" : "nav");
      expect(toc.map(({ label, href, level }) => ({ label, href, level }))).toEqual(
        fixture.chapters.map((chapter) => ({
          label: chapter.title,
          href: chapter.href,
          level: 0,
        })),
      );
      expect(unpacked.entries).toEqual(expect.arrayContaining(fixture.chapters.map((c) => c.path)));

      const chapterDocuments = await Promise.all(
        fixture.chapters.map((chapter) =>
          fs.readFile(workspacePath(workspace, chapter.path), "utf8"),
        ),
      );
      const allChapters = chapterDocuments.join("\n");
      expect(allChapters).toContain("你好，世界");
      expect(allChapters).toMatch(/<em>[^]*<strong>inline 元素<\/strong>[^]*<\/em>/);
      expect(allChapters).toContain("<pre>");
      expect(allChapters).toContain('href="chapter-2.xhtml#code"');
    },
  );
});
