/**
 * 标注存储测试。
 *
 * 重点在 {@link extractAnnotations} 的**位置口径**：
 * TextPositionSelector 的 start/end 必须对应「剥离标记后的原文」，
 * 而不是带着 ✎ 和批注块的当前文本。口径错了，索引和原文就对不上。
 */

import { describe, it, expect, afterAll } from "vitest";
import { promises as fs, existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { unpackEpub } from "../epub/ocf.js";
import { parseOpf, spineHrefs, resolveHref } from "../epub/opf.js";
import { parseXhtml, serializeXhtml, assertBodyUnchanged } from "../epub/integrity.js";
import { epub2GroupClassToken, groupIdFromEpub2Classes, hlColorClass, HL_COLORS } from "../epub/marks.js";
import { applyHighlight, resolveOffset, allTextNodes, setHighlightColor } from "./highlight.js";
import { attachNote, detachNote, readNote } from "./note.js";
import { EpubPathError } from "../epub/paths.js";
import { createEpubFixture } from "../../test/fixtures/epub.js";
import { SAMPLE_EPUB, hasSample } from "../../test/sample.js";
import {
  extractAnnotations,
  mergeAnnotationMetadata,
  rebuildFromWorkspace,
  loadStore,
  saveStore,
  newAnnotationId,
  STORE_VERSION,
  type Annotation,
  type AnnotationStore,
  type TextPositionSelector,
  type TextQuoteSelector,
} from "./store.js";

const tempDirs: string[] = [];
const TS = "2026-07-27T00:00:00.000Z";
const FIXTURE_TEXT = "Deterministic annotation text remains recoverable without its index. ".repeat(10);

const wrap = (body: string) => `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body>${body}</body></html>`;

function bodyOf(doc: Document): Element {
  const el = doc.getElementsByTagName("body")[0];
  if (!el) throw new Error("没有 body");
  return el as unknown as Element;
}

async function tempDir(prefix: string): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterAll(async () => {
  for (const d of tempDirs) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

async function syntheticWorkspace(href: string): Promise<{ root: string; opfPath: string }> {
  const root = await tempDir("note-tools-store-synthetic-");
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

const posOf = (sel: readonly unknown[]) =>
  sel.find((s): s is TextPositionSelector => (s as TextPositionSelector).type === "TextPositionSelector")!;
const quoteOf = (sel: readonly unknown[]) =>
  sel.find((s): s is TextQuoteSelector => (s as TextQuoteSelector).type === "TextQuoteSelector")!;

describe("rebuildFromWorkspace —— 安全路径错误", () => {
  it("恶意 manifest href 不能被吞成缺章或 warning", async () => {
    const ws = await syntheticWorkspace("../../escape.xhtml");
    await expect(rebuildFromWorkspace(ws.root, ws.opfPath)).rejects.toBeInstanceOf(EpubPathError);
  });

  it("真正缺失的章节仍可跳过", async () => {
    const ws = await syntheticWorkspace("missing.xhtml");
    await expect(rebuildFromWorkspace(ws.root, ws.opfPath)).resolves.toEqual({
      annotations: [],
      warnings: [],
    });
  });
});

// ---------------------------------------------------------------------------

describe("extractAnnotations —— 位置口径", () => {
  const SRC = wrap(`<p>这段话讲了重要概念，然后继续说下去</p>`);

  it("单处高亮：start/end 对应原文字符区间", () => {
    const doc = parseXhtml(SRC);
    const body = bodyOf(doc);
    applyHighlight(resolveOffset(body, 5), resolveOffset(body, 9), { groupId: "g1" });

    const { annotations } = extractAnnotations(serializeXhtml(doc), "Text/ch1.html", TS);
    expect(annotations).toHaveLength(1);

    const a = annotations[0]!;
    expect(a.id).toBe("g1");
    expect(a.anchorId).toBe("hl-g1");
    expect(a.chapter).toBe("Text/ch1.html");

    const pos = posOf(a.target.selector);
    expect([pos.start, pos.end]).toEqual([5, 9]);

    const quote = quoteOf(a.target.selector);
    expect(quote.exact).toBe("重要概念");
    expect(quote.prefix).toBe("这段话讲了");
    expect(quote.suffix).toBe("，然后继续说下去");
  });

  it("EPUB 2 只有可逆 class token 时也能恢复完整标注", () => {
    const groupId = "重点💡-7";
    const groupClass = epub2GroupClassToken(groupId);
    expect(groupClass).toMatch(/^[A-Za-z_:][A-Za-z0-9._:-]*$/);
    expect(groupIdFromEpub2Classes(["unrelated", groupClass])).toBe(groupId);

    const epub2 = wrap(
      `<p>前缀<span class="nt-hl ${groupClass}" id="hl-epub2">重要概念</span>` +
        `<a class="nt-ref" href="#note-${groupId}"><sup>✎</sup></a>后缀</p>` +
        `<div class="nt-note" id="note-${groupId}"><p>EPUB 2 批注</p></div>`,
    );

    const { annotations, warnings } = extractAnnotations(epub2, "Text/epub2.xhtml", TS);
    expect(warnings).toEqual([]);
    expect(annotations).toHaveLength(1);

    const annotation = annotations[0]!;
    expect(annotation.id).toBe(groupId);
    expect(annotation.anchorId).toBe("hl-epub2");
    expect(annotation.body?.value).toBe("EPUB 2 批注");
    expect(posOf(annotation.target.selector)).toEqual({
      type: "TextPositionSelector",
      start: 2,
      end: 6,
    });
    expect(quoteOf(annotation.target.selector)).toEqual({
      type: "TextQuoteSelector",
      exact: "重要概念",
      prefix: "前缀",
      suffix: "后缀",
    });
  });

  it("★ 挂了批注之后，位置口径不能被 ✎ 和批注块污染", () => {
    const doc = parseXhtml(SRC);
    const body = bodyOf(doc);
    applyHighlight(resolveOffset(body, 5), resolveOffset(body, 9), { groupId: "g1" });
    attachNote(body, "g1", "这段要背下来");

    const { annotations } = extractAnnotations(serializeXhtml(doc), "Text/ch1.html", TS);
    const a = annotations[0]!;

    // ✎ 不计入偏移，批注块也不计入
    expect([posOf(a.target.selector).start, posOf(a.target.selector).end]).toEqual([5, 9]);
    expect(quoteOf(a.target.selector).suffix).toBe("，然后继续说下去");
    expect(a.body?.value).toBe("这段要背下来");
  });

  it("跨元素高亮：多个 span 拼回完整引文", () => {
    const src = wrap(`<p>这段话讲了<em>重要概念</em>，然后继续</p>`);
    const doc = parseXhtml(src);
    const body = bodyOf(doc);
    applyHighlight(resolveOffset(body, 4), resolveOffset(body, 10), { groupId: "g2" });

    const { annotations } = extractAnnotations(serializeXhtml(doc), "c.html", TS);
    expect(quoteOf(annotations[0]!.target.selector).exact).toBe("了重要概念，");
    expect(posOf(annotations[0]!.target.selector)).toEqual({
      type: "TextPositionSelector",
      start: 4,
      end: 10,
    });
  });

  it("多处高亮按出现顺序排列", () => {
    const doc = parseXhtml(SRC);
    const body = bodyOf(doc);
    applyHighlight(resolveOffset(body, 10), resolveOffset(body, 13), { groupId: "later" });
    applyHighlight(resolveOffset(body, 0), resolveOffset(body, 3), { groupId: "earlier" });

    const { annotations } = extractAnnotations(serializeXhtml(doc), "c.html", TS);
    expect(annotations.map((a) => a.id)).toEqual(["earlier", "later"]);
  });

  it("没有标注的文档返回空列表", () => {
    expect(extractAnnotations(SRC, "c.html", TS).annotations).toEqual([]);
  });

  it("孤儿批注（高亮被误删）要发出警告，而不是静默吞掉", () => {
    const broken = wrap(
      `<p>这段话讲了重要概念</p>` +
        `<aside class="nt-note" id="note-ghost"><p>找不到主人的批注</p></aside>`,
    );
    const { annotations, warnings } = extractAnnotations(broken, "c.html", TS);
    expect(annotations).toEqual([]);
    expect(warnings.join()).toContain("note-ghost");
  });
});

describe("extractAnnotations —— 颜色从 XHTML 读回", () => {
  const SRC = wrap(`<p>这段话讲了<em>重要概念</em>，然后继续说下去</p>`);

  function withColor(color?: "amber" | "rose" | "sky" | "mint"): string {
    const doc = parseXhtml(SRC);
    const body = bodyOf(doc);
    applyHighlight(resolveOffset(body, 5), resolveOffset(body, 9), {
      groupId: "g1",
      ...(color ? { extraClass: hlColorClass(color) } : {}),
    });
    return serializeXhtml(doc);
  }

  it("★ 颜色的真相在 XHTML 里，不在 index.json 里", () => {
    // 这条是本次改动的核心：从前 color 只活在索引里，索引一丢颜色就没了，
    // 「XHTML 是真相」那条设计原则对颜色是失效的。
    const { annotations } = extractAnnotations(withColor("sky"), "c.html", TS);
    expect(annotations).toHaveLength(1);
    expect(annotations[0]!.color).toBe("sky");
  });

  it("每种颜色都读得回来", () => {
    for (const color of HL_COLORS) {
      const { annotations } = extractAnnotations(withColor(color), "c.html", TS);
      expect(annotations[0]!.color).toBe(color);
    }
  });

  it("没有颜色 token 时不写 color 字段——留给旧索引继承的余地", () => {
    const { annotations, warnings } = extractAnnotations(withColor(), "c.html", TS);
    expect(annotations[0]!.color).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it("不认识的 nt-hl-* 不算颜色", () => {
    const weird = wrap(
      `<p>前缀<span class="nt-hl nt-hl-chartreuse" data-hl="g1" id="hl-g1">重要概念</span>后缀</p>`,
    );
    const { annotations } = extractAnnotations(weird, "c.html", TS);
    expect(annotations[0]!.color).toBeUndefined();
  });

  it("★ 组内颜色不一致要报 warning，不能静默归并", () => {
    // 跨元素高亮被切成多段，各段理应同色。不同色说明 XHTML 被外部工具改过——
    // 静默取第一个会让用户永远发现不了书被改坏了。
    const mixed = wrap(
      `<p><span class="nt-hl nt-hl-sky" data-hl="g1" id="hl-g1">前半</span>` +
        `<em><span class="nt-hl nt-hl-rose" data-hl="g1">后半</span></em></p>`,
    );
    const { annotations, warnings } = extractAnnotations(mixed, "c.html", TS);
    expect(annotations).toHaveLength(1);
    expect(annotations[0]!.color).toBe("sky"); // 按第一段归并
    expect(warnings.join()).toContain("颜色不一致");
  });

  it("EPUB 2 的组 id token 不会被错当成颜色", () => {
    const groupId = "重点💡-7";
    const groupClass = epub2GroupClassToken(groupId);
    const epub2 = wrap(
      `<p>前缀<span class="nt-hl ${groupClass}" id="hl-epub2">重要概念</span>后缀</p>`,
    );
    const { annotations } = extractAnnotations(epub2, "c.html", TS);
    expect(annotations[0]!.id).toBe(groupId);
    expect(annotations[0]!.color).toBeUndefined();
  });

  it("EPUB 2 形态下颜色与组 id 可以共存", () => {
    const groupId = "g-epub2";
    const groupClass = epub2GroupClassToken(groupId);
    const epub2 = wrap(
      `<p>前缀<span class="nt-hl ${groupClass} ${hlColorClass("mint")}" id="hl-epub2">重要概念</span>后缀</p>`,
    );
    const { annotations } = extractAnnotations(epub2, "c.html", TS);
    expect(annotations[0]!.id).toBe(groupId);
    expect(annotations[0]!.color).toBe("mint");
  });
});

describe("★ 改色往返 —— 旧颜色不许从索引里复活", () => {
  // 这一组锁的是一个**设计阶段就推演出来、但很难在使用中察觉**的 bug：
  //
  //   mergeAnnotationMetadata 只在 `color === undefined` 时继承旧索引的值。
  //   如果「改回默认色」不写下 token，重建出来的 color 就是 undefined，
  //   于是旧颜色被原样贴回去——用户改了色，保存也成功了，可颜色纹丝不动，
  //   而且没有任何报错。
  //
  // 防线是：任何一次显式选色都写 token，**包括默认色**。
  const SRC = wrap(`<p>这段话讲了<em>重要概念</em>，然后继续说下去</p>`);

  function build(color?: "amber" | "rose" | "sky" | "mint"): { doc: Document; body: Element } {
    const doc = parseXhtml(SRC);
    const body = bodyOf(doc);
    applyHighlight(resolveOffset(body, 5), resolveOffset(body, 9), {
      groupId: "g1",
      ...(color ? { extraClass: hlColorClass(color) } : {}),
    });
    return { doc, body };
  }

  /** 旧索引：这处高亮曾经是 sky */
  const previous: Annotation[] = [
    {
      id: "g1",
      anchorId: "hl-g1",
      chapter: "c.html",
      target: { source: "c.html", selector: [] },
      color: "sky",
      created: "2024-01-01T00:00:00.000Z",
    },
  ];

  it("★ 显式改回默认色后，索引里的 sky 不能卷土重来", () => {
    const { doc, body } = build("sky");
    setHighlightColor(body, "g1", "amber"); // 用户点了琥珀色那个点

    const rebuilt = extractAnnotations(serializeXhtml(doc), "c.html", TS).annotations;
    expect(rebuilt[0]!.color).toBe("amber"); // XHTML 里确实写下了 token

    const merged = mergeAnnotationMetadata(rebuilt, previous);
    expect(merged[0]!.color).toBe("amber"); // ← 防线：不是 "sky"
    expect(merged[0]!.created).toBe("2024-01-01T00:00:00.000Z"); // created 仍照常继承
  });

  it("改成另一种颜色时，XHTML 同样说了算", () => {
    const { doc, body } = build("sky");
    setHighlightColor(body, "g1", "mint");

    const rebuilt = extractAnnotations(serializeXhtml(doc), "c.html", TS).annotations;
    expect(mergeAnnotationMetadata(rebuilt, previous)[0]!.color).toBe("mint");
  });

  it("从未选过色的老高亮才继承旧索引——这是向后兼容，不是 bug", () => {
    // 没有 token = 「这处高亮是加颜色分级之前划的」。
    // 此时继承旧索引里的值是对的：那是唯一还留着颜色信息的地方。
    const { doc } = build();
    const rebuilt = extractAnnotations(serializeXhtml(doc), "c.html", TS).annotations;
    expect(rebuilt[0]!.color).toBeUndefined();
    expect(mergeAnnotationMetadata(rebuilt, previous)[0]!.color).toBe("sky");
  });

  it("上色 → 存 → 重建，颜色一路活着", () => {
    for (const color of HL_COLORS) {
      const { doc } = build(color);
      const once = extractAnnotations(serializeXhtml(doc), "c.html", TS).annotations;
      expect(once[0]!.color).toBe(color);

      // 再走一轮：重建的产物喂回去，结果必须稳定（幂等）
      const twice = extractAnnotations(serializeXhtml(doc), "c.html", TS).annotations;
      expect(mergeAnnotationMetadata(twice, once)[0]!.color).toBe(color);
    }
  });
});

describe("attachNote / detachNote / readNote", () => {
  const SRC = wrap(`<p>这段话讲了重要概念，然后继续说下去</p>`);

  function marked(): { doc: Document; body: Element } {
    const doc = parseXhtml(SRC);
    const body = bodyOf(doc);
    applyHighlight(resolveOffset(body, 5), resolveOffset(body, 9), { groupId: "g1" });
    return { doc, body };
  }

  it("注入后能读回，且补上了 xmlns:epub", () => {
    const { doc, body } = marked();
    attachNote(body, "g1", "面试常问");

    const out = serializeXhtml(doc);
    expect(out).toContain('xmlns:epub="http://www.idpf.org/2007/ops"');
    expect(out).toContain('epub:type="noteref"');
    expect(out).toContain('epub:type="footnote"');
    expect(readNote(body, "g1")).toBe("面试常问");
  });

  it("重复挂批注是覆盖而非叠加（幂等）", () => {
    const { doc, body } = marked();
    attachNote(body, "g1", "第一版");
    attachNote(body, "g1", "第二版");

    const out = serializeXhtml(doc);
    expect(readNote(body, "g1")).toBe("第二版");
    expect(out.match(/nt-note/g) ?? []).toHaveLength(1);
    expect(out.match(/nt-ref/g) ?? []).toHaveLength(1);
  });

  it("摘掉批注后，正文回到只有高亮的状态", () => {
    const { doc, body } = marked();
    const before = serializeXhtml(doc);
    attachNote(body, "g1", "临时想法");
    expect(detachNote(body, "g1")).toBe(true);
    // xmlns:epub 声明会留下——无害，且下次挂批注省一步。除此之外必须完全一致
    expect(serializeXhtml(doc).replace(/ xmlns:epub="[^"]*"/, "")).toBe(before);
    expect(readNote(body, "g1")).toBeNull();
  });

  it("挂批注不会改动正文（零篡改断言仍成立）", () => {
    const { doc, body } = marked();
    attachNote(body, "g1", "这里其实和 red zone 有关");
    const r = assertBodyUnchanged(SRC, serializeXhtml(doc));
    expect(r.ok, r.detail).toBe(true);
  });

  it("给不存在的高亮组挂批注要报错", () => {
    const { body } = marked();
    expect(() => attachNote(body, "nope", "x")).toThrow(/找不到高亮组/);
  });
});

describe("loadStore / saveStore", () => {
  it("存了能读回来", async () => {
    const dir = await tempDir("note-tools-store-");
    const file = path.join(dir, "index.json");

    const store: AnnotationStore = {
      version: STORE_VERSION,
      book: {
        id: "abc123",
        contentHash: "abc123deadbeef",
        title: "测试书",
        creator: "某人",
        declaredId: "urn:uuid:x",
        epubVersion: "2.0",
        spineCount: 3,
        textLength: 100,
        degraded: false,
      },
      annotations: [],
      updatedAt: "",
    };

    await saveStore(file, store, () => new Date(TS));
    const back = await loadStore(file);
    expect(back?.book.id).toBe("abc123");
    expect(back?.updatedAt).toBe(TS);
  });

  it("文件不存在返回 null，而不是抛错", async () => {
    const dir = await tempDir("note-tools-store-");
    expect(await loadStore(path.join(dir, "nope.json"))).toBeNull();
  });

  it("版本不兼容要报错，不能拿旧格式硬解", async () => {
    const dir = await tempDir("note-tools-store-");
    const file = path.join(dir, "index.json");
    await fs.writeFile(file, JSON.stringify({ version: 99, annotations: [] }), "utf8");
    await expect(loadStore(file)).rejects.toThrow(/版本不兼容/);
  });

  it("写盘是原子的：不留下 .tmp 残骸", async () => {
    const dir = await tempDir("note-tools-store-");
    const file = path.join(dir, "index.json");
    const store = {
      version: STORE_VERSION,
      book: { id: "x" },
      annotations: [],
      updatedAt: "",
    } as unknown as AnnotationStore;

    await saveStore(file, store);
    expect(await fs.readdir(dir)).toEqual(["index.json"]);
  });

  it("id 生成器不重样", () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newAnnotationId()));
    expect(ids.size).toBe(1000);
  });
});

describe("repository EPUB fixture — deterministic index recovery", () => {
  it("rebuilds the same highlight and note after index.json is deleted", async () => {
    const dir = await tempDir("note-tools-store-fixture-");
    const fixture = await createEpubFixture(dir, {
      version: "3.0",
      title: "Recoverable Fixture",
      creator: "Fixture Author",
      identifier: "urn:fixture:index-recovery",
      chapters: [{
        id: "recoverable",
        href: "Text/recoverable.xhtml",
        title: "Recoverable Chapter",
        body: `<p>${FIXTURE_TEXT}</p>`,
      }],
    });
    const workspace = path.join(dir, "workspace");
    const { root, opfPath } = await unpackEpub(fixture.epubPath, workspace);
    expect(opfPath).toBe(fixture.opfPath);

    const chapterFile = path.join(root, fixture.chapters[0]!.path);
    const original = await fs.readFile(chapterFile, "utf8");
    const doc = parseXhtml(original);
    const body = bodyOf(doc);
    applyHighlight(resolveOffset(body, 20), resolveOffset(body, 55), { groupId: "fixture-survivor" });
    attachNote(body, "fixture-survivor", "recovered fixture note");
    const marked = serializeXhtml(doc);
    const integrity = assertBodyUnchanged(original, marked);
    expect(integrity.ok, integrity.detail).toBe(true);
    await fs.writeFile(chapterFile, marked, "utf8");

    const now = () => new Date(TS);
    const beforeLoss = await rebuildFromWorkspace(root, opfPath, now);
    expect(beforeLoss.warnings).toEqual([]);
    expect(beforeLoss.annotations).toHaveLength(1);

    const indexFile = path.join(dir, "index.json");
    await saveStore(indexFile, {
      version: STORE_VERSION,
      book: {
        id: "fixture-index-recovery",
        contentHash: "0".repeat(64),
        title: "Recoverable Fixture",
        creator: "Fixture Author",
        declaredId: "urn:fixture:index-recovery",
        epubVersion: fixture.version,
        spineCount: fixture.chapters.length,
        textLength: FIXTURE_TEXT.length,
        degraded: false,
      },
      annotations: beforeLoss.annotations,
      updatedAt: "",
    }, now);
    expect((await loadStore(indexFile))?.annotations).toEqual(beforeLoss.annotations);

    await fs.rm(indexFile);
    expect(await loadStore(indexFile)).toBeNull();

    const rebuilt = await rebuildFromWorkspace(root, opfPath, now);
    expect(rebuilt).toEqual(beforeLoss);
    expect(rebuilt.annotations[0]?.id).toBe("fixture-survivor");
    expect(rebuilt.annotations[0]?.body?.value).toBe("recovered fixture note");
  });
});

// ---------------------------------------------------------------------------

describe.skipIf(!hasSample)("端到端 —— 真书《Java并发编程的艺术》", () => {
  it("划 3 处高亮 + 2 条批注 → 从工作副本重建索引，一条不漏", async () => {
    const dir = await tempDir("note-tools-e2e-");
    const { root, opfPath } = await unpackEpub(SAMPLE_EPUB, dir);
    const opf = parseOpf(await fs.readFile(path.join(root, opfPath), "utf8"));

    // 找三个正文够长的章节，各划一处
    const picked: string[] = [];
    for (const href of spineHrefs(opf)) {
      if (picked.length >= 3) break;
      const abs = path.join(root, resolveHref(opfPath, href));
      const xhtml = await fs.readFile(abs, "utf8").catch(() => null);
      if (!xhtml) continue;

      const doc = parseXhtml(xhtml);
      const body = bodyOf(doc);
      const total = allTextNodes(body).reduce((n, t) => n + t.data.length, 0);
      if (total < 400) continue;

      const gid = `g${picked.length}`;
      applyHighlight(resolveOffset(body, 100), resolveOffset(body, 160), { groupId: gid });
      if (picked.length < 2) attachNote(body, gid, `第 ${picked.length + 1} 条批注`);

      // 每一步都守住零篡改
      const r = assertBodyUnchanged(xhtml, serializeXhtml(doc));
      expect(r.ok, `${href}: ${r.detail}`).toBe(true);

      await fs.writeFile(abs, serializeXhtml(doc), "utf8");
      picked.push(href);
    }
    expect(picked).toHaveLength(3);

    const { annotations, warnings } = await rebuildFromWorkspace(root, opfPath, () => new Date(TS));

    expect(warnings).toEqual([]);
    expect(annotations).toHaveLength(3);
    expect(annotations.filter((a) => a.body).length).toBe(2);
    expect(annotations.map((a) => a.chapter).sort()).toEqual([...picked].sort());

    for (const a of annotations) {
      const quote = quoteOf(a.target.selector);
      expect(quote.exact.length).toBeGreaterThan(0);
      expect(posOf(a.target.selector).end - posOf(a.target.selector).start).toBe(quote.exact.length);
    }

    console.log(`  ✓ 重建出 ${annotations.length} 条标注，其中 ${annotations.filter((a) => a.body).length} 条带批注`);
    console.log(`    示例引文: "${quoteOf(annotations[0]!.target.selector).exact.slice(0, 30)}…"`);
  });

  it("index.json 丢了也能从书本身长回来（后悔药）", async () => {
    const dir = await tempDir("note-tools-rebuild-");
    const { root, opfPath } = await unpackEpub(SAMPLE_EPUB, dir);
    const opf = parseOpf(await fs.readFile(path.join(root, opfPath), "utf8"));

    // 找一个正文够长的章节（不能用 find + async 回调，Promise 永远是 truthy）
    let target: { href: string; abs: string } | null = null;
    for (const h of spineHrefs(opf)) {
      const abs = path.join(root, resolveHref(opfPath, h));
      const x = await fs.readFile(abs, "utf8").catch(() => "");
      if (x.length > 3000) {
        target = { href: h, abs };
        break;
      }
    }
    expect(target).not.toBeNull();

    const doc = parseXhtml(await fs.readFile(target!.abs, "utf8"));
    const body = bodyOf(doc);
    applyHighlight(resolveOffset(body, 20), resolveOffset(body, 50), { groupId: "survivor" });
    attachNote(body, "survivor", "这条批注要活下来");
    await fs.writeFile(target!.abs, serializeXhtml(doc), "utf8");

    // 模拟 index.json 被删：连续重建两次，结果必须一致（重建是确定性的）
    const first = await rebuildFromWorkspace(root, opfPath, () => new Date(TS));
    const second = await rebuildFromWorkspace(root, opfPath, () => new Date(TS));

    expect(first.annotations).toEqual(second.annotations);
    const a = first.annotations.find((x) => x.id === "survivor");
    expect(a?.body?.value).toBe("这条批注要活下来");
    expect(a?.chapter).toBe(target!.href);
  });
});
