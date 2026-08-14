/**
 * DOM 切分算法的测试。
 *
 * 重点不在几个手写用例，而在最后那两组**用真书跑的模糊测试**：
 * 随机划几百处选区，每一处都断言「剥离标记后正文与原文逐字相同」。
 *
 * 手写用例只能覆盖你想得到的情况；跨元素切分的 bug 恰恰藏在想不到的地方
 * （某个节点正好只有一个字符、选区正好停在标签边界、pre 里的换行……）。
 */

import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import JSZip from "jszip";
import { parseXhtml, serializeXhtml, assertBodyUnchanged, MARK } from "../epub/integrity.js";
import { SAMPLE_EPUB } from "../../test/sample.js";
import {
  epub2GroupClassToken,
  hlColorClass,
  hlColorFromClasses,
  isHlColor,
  isHlColorClass,
  HL_COLORS,
  DEFAULT_HL_COLOR,
} from "../epub/marks.js";
import {
  applyHighlight,
  removeHighlight,
  setHighlightColor,
  highlightColorOf,
  resolveOffset,
  allTextNodes,
  OverlapError,
  MAX_HIGHLIGHT_DEPTH,
} from "./highlight.js";
import { attachNote } from "./note.js";
import { extractAnnotations } from "./store.js";

const TS = "2026-08-01T00:00:00.000Z";


const wrap = (body: string) => `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body>${body}</body></html>`;

function bodyOf(doc: Document): Element {
  const el = doc.getElementsByTagName("body")[0];
  if (!el) throw new Error("没有 body");
  return el as unknown as Element;
}

/** 在 [from, to) 这个字符区间上划重点，返回序列化后的 XHTML */
function highlightRange(xhtml: string, from: number, to: number, groupId = "1"): string {
  const doc = parseXhtml(xhtml);
  const body = bodyOf(doc);
  applyHighlight(resolveOffset(body, from), resolveOffset(body, to), { groupId });
  return serializeXhtml(doc);
}

// ---------------------------------------------------------------------------

describe("applyHighlight —— 基本情形", () => {
  const src = wrap(`<p>这段话讲了<em>重要概念</em>，然后继续说</p><p>下一段也要划进去</p>`);

  it("同一文本节点内", () => {
    const out = highlightRange(src, 2, 5); // 「话讲了」
    expect(out).toContain(`<span class="${MARK.HL_CLASS}" data-hl="1" id="hl-1">话讲了</span>`);
    expect(assertBodyUnchanged(src, out).ok).toBe(true);
  });

  it("跨 <em> 边界：切成多段，各留在原父元素里", () => {
    const out = highlightRange(src, 4, 10); // 「了重要概念，」
    const doc = parseXhtml(out);
    const spans = Array.from(doc.getElementsByTagName("span"));
    expect(spans.length).toBe(3); // 「了」/「重要概念」/「，」
    // 锚点只能有一个
    expect(spans.filter((s) => s.getAttribute("id")).length).toBe(1);
    // 同组共享 data-hl
    expect(spans.every((s) => s.getAttribute("data-hl") === "1")).toBe(true);
    expect(assertBodyUnchanged(src, out).ok).toBe(true);
  });

  it("跨段落边界", () => {
    const out = highlightRange(src, 12, 20);
    expect(assertBodyUnchanged(src, out).ok).toBe(true);
    expect(out).toContain(`data-hl="1"`);
  });

  it("整篇全选", () => {
    const doc = parseXhtml(src);
    const body = bodyOf(doc);
    const total = allTextNodes(body).reduce((n, t) => n + t.data.length, 0);
    const out = highlightRange(src, 0, total);
    expect(assertBodyUnchanged(src, out).ok).toBe(true);
  });

  it("端点落在节点边界（offset=0 / offset=length）也不出错", () => {
    expect(assertBodyUnchanged(src, highlightRange(src, 0, 5)).ok).toBe(true);
    expect(assertBodyUnchanged(src, highlightRange(src, 5, 9)).ok).toBe(true);
  });

  it("反向选区（从后往前划）自动纠正", () => {
    const forward = highlightRange(src, 2, 8);
    const doc = parseXhtml(src);
    const body = bodyOf(doc);
    applyHighlight(resolveOffset(body, 8), resolveOffset(body, 2), { groupId: "1" });
    expect(serializeXhtml(doc)).toBe(forward);
  });

  it("空选区应报错", () => {
    const doc = parseXhtml(src);
    const body = bodyOf(doc);
    expect(() =>
      applyHighlight(resolveOffset(body, 3), resolveOffset(body, 3), { groupId: "1" }),
    ).toThrow();
  });
});

describe("applyHighlight —— <pre> 里的空白必须原样保留", () => {
  const src = wrap(
    `<pre>public void run() {\n    synchronized (lock) {\n        count++;\n    }\n}</pre>`,
  );

  it("整段代码高亮后，缩进与换行一字不差", () => {
    const doc = parseXhtml(src);
    const body = bodyOf(doc);
    const total = allTextNodes(body).reduce((n, t) => n + t.data.length, 0);
    const out = highlightRange(src, 0, total);
    const r = assertBodyUnchanged(src, out);
    expect(r.ok, r.detail).toBe(true);
    expect(out).toContain("    synchronized");
  });

  it("跨行选中代码片段", () => {
    const out = highlightRange(src, 20, 55);
    const r = assertBodyUnchanged(src, out);
    expect(r.ok, r.detail).toBe(true);
  });
});

describe("重叠高亮 —— 嵌套表示", () => {
  const src = wrap(`<p>这段话讲了重要概念，然后继续说下去</p>`);

  /** 施加一组高亮，返回 doc / body 方便继续操作 */
  function build(ranges: Array<[number, number, string]>): { doc: Document; body: Element } {
    const doc = parseXhtml(src);
    const body = bodyOf(doc);
    for (const [from, to, groupId] of ranges) {
      applyHighlight(resolveOffset(body, from), resolveOffset(body, to), { groupId });
    }
    return { doc, body };
  }

  /** 从序列化结果重建，取出各组的 [start,end) 与引文 */
  function rebuild(doc: Document): Map<string, { start: number; end: number; exact: string }> {
    const { annotations } = extractAnnotations(serializeXhtml(doc), "c.html", TS);
    return new Map(
      annotations.map((a) => {
        const pos = a.target.selector.find((s) => s.type === "TextPositionSelector") as
          | { start: number; end: number }
          | undefined;
        const quote = a.target.selector.find((s) => s.type === "TextQuoteSelector") as
          | { exact: string }
          | undefined;
        return [a.id, { start: pos!.start, end: pos!.end, exact: quote!.exact }];
      }),
    );
  }

  it("★ 部分交叠：两组的区间与引文都必须准确", () => {
    // A=[0,5) B=[3,8)，交叠区 [3,5)
    const { doc, body } = build([[0, 5, "A"], [3, 8, "B"]]);
    const got = rebuild(doc);

    expect(got.get("A")).toEqual({ start: 0, end: 5, exact: "这段话讲了" });
    expect(got.get("B")).toEqual({ start: 3, end: 8, exact: "讲了重要概" });
    expect(assertBodyUnchanged(src, serializeXhtml(doc)).ok).toBe(true);
    // 交叠处确实形成了嵌套，而不是把某一组切断
    expect(highlightColorOf(body, "A")).toBeNull(); // 只是确认组还在
  });

  it("★ 完全包含：先划大的，再划里面的短语", () => {
    const { doc } = build([[0, 10, "外"], [4, 7, "内"]]);
    const got = rebuild(doc);
    expect(got.get("外")).toEqual({ start: 0, end: 10, exact: "这段话讲了重要概念，" });
    expect(got.get("内")).toEqual({ start: 4, end: 7, exact: "了重要" });
  });

  it("★ 完全覆盖：先划短语，再划把它包住的整句", () => {
    // 这一种最容易出错——后划的那组会被切成「前段 + 嵌套段 + 后段」三截
    const { doc } = build([[4, 7, "内"], [0, 10, "外"]]);
    const got = rebuild(doc);
    expect(got.get("内")).toEqual({ start: 4, end: 7, exact: "了重要" });
    expect(got.get("外")).toEqual({ start: 0, end: 10, exact: "这段话讲了重要概念，" });
  });

  it("三层嵌套下各组区间仍然准确", () => {
    const { doc } = build([[0, 12, "一"], [2, 10, "二"], [4, 8, "三"]]);
    const got = rebuild(doc);
    expect([got.get("一")!.start, got.get("一")!.end]).toEqual([0, 12]);
    expect([got.get("二")!.start, got.get("二")!.end]).toEqual([2, 10]);
    expect([got.get("三")!.start, got.get("三")!.end]).toEqual([4, 8]);
  });

  it("★ 删外层，内层完好；删内层，外层完好", () => {
    const a = build([[0, 10, "外"], [4, 7, "内"]]);
    removeHighlight(a.body, "外");
    const afterOuterGone = rebuild(a.doc);
    expect(afterOuterGone.has("外")).toBe(false);
    expect(afterOuterGone.get("内")).toEqual({ start: 4, end: 7, exact: "了重要" });

    const b = build([[0, 10, "外"], [4, 7, "内"]]);
    removeHighlight(b.body, "内");
    const afterInnerGone = rebuild(b.doc);
    expect(afterInnerGone.has("内")).toBe(false);
    expect(afterInnerGone.get("外")).toEqual({ start: 0, end: 10, exact: "这段话讲了重要概念，" });
  });

  it("两组都删掉之后，DOM 完全回到原样", () => {
    const { doc, body } = build([[0, 10, "外"], [4, 7, "内"]]);
    removeHighlight(body, "内");
    removeHighlight(body, "外");
    expect(serializeXhtml(doc)).toBe(src);
  });

  it("反复「划重叠 → 删」100 次不堆积碎片", () => {
    const { doc, body } = build([[0, 12, "底"]]);
    for (let i = 0; i < 100; i++) {
      applyHighlight(resolveOffset(body, 3), resolveOffset(body, 9), { groupId: `g${i}` });
      removeHighlight(body, `g${i}`);
    }
    removeHighlight(body, "底");
    expect(serializeXhtml(doc)).toBe(src);
    expect(allTextNodes(body).length).toBe(1);
  });

  it("★ 超过深度上限时抛错，且文档逐字节未变", () => {
    // 这条锁住「检查在切分之前」：失败的操作绝不能留下切碎的文本节点
    const ranges: Array<[number, number, string]> = [];
    for (let i = 0; i < MAX_HIGHLIGHT_DEPTH; i++) ranges.push([i, 12 - i, `L${i}`]);
    const { doc, body } = build(ranges);

    const before = serializeXhtml(doc);
    expect(() =>
      applyHighlight(resolveOffset(body, 5), resolveOffset(body, 7), { groupId: "太深了" }),
    ).toThrow(OverlapError);
    expect(serializeXhtml(doc)).toBe(before); // ← DOM 一个字节都没动
  });

  it("不相交的相邻高亮仍然共存，不会被误判成叠层", () => {
    const { doc } = build([[0, 5, "左"], [8, 12, "右"]]);
    const got = rebuild(doc);
    expect(got.get("左")).toEqual({ start: 0, end: 5, exact: "这段话讲了" });
    expect(got.get("右")).toEqual({ start: 8, end: 12, exact: "念，然后" });
    expect(assertBodyUnchanged(src, serializeXhtml(doc)).ok).toBe(true);
  });

  it("★ 内层带批注时，外层的引文与区间不受污染", () => {
    const { doc, body } = build([[0, 10, "外"], [4, 7, "内"]]);
    attachNote(body, "内", "这个短语要背下来");

    const got = rebuild(doc);
    expect(got.get("外")).toEqual({ start: 0, end: 10, exact: "这段话讲了重要概念，" });
    expect(got.get("内")).toEqual({ start: 4, end: 7, exact: "了重要" });

    const { annotations } = extractAnnotations(serializeXhtml(doc), "c.html", TS);
    expect(annotations.find((a) => a.id === "内")?.body?.value).toBe("这个短语要背下来");
    expect(annotations.find((a) => a.id === "外")?.body).toBeUndefined();
  });

  it("EPUB 2 形态（只有 class token）下，嵌套结构同样能重建", () => {
    const { doc } = build([[0, 10, "外"], [4, 7, "内"]]);
    for (const span of Array.from(doc.getElementsByTagName("span")) as unknown as Element[]) {
      const gid = span.getAttribute("data-hl");
      if (!gid) continue;
      span.setAttribute("class", `${MARK.HL_CLASS} ${epub2GroupClassToken(gid)}`);
      span.removeAttribute("data-hl");
    }
    const got = rebuild(doc);
    expect(got.get("外")).toEqual({ start: 0, end: 10, exact: "这段话讲了重要概念，" });
    expect(got.get("内")).toEqual({ start: 4, end: 7, exact: "了重要" });
  });
});

describe("removeHighlight —— 删除后应完全还原", () => {
  it("删掉唯一一组高亮，DOM 回到原样", () => {
    const src = wrap(`<p>这段话讲了<em>重要概念</em>，然后继续说</p>`);
    const doc = parseXhtml(src);
    const body = bodyOf(doc);
    applyHighlight(resolveOffset(body, 4), resolveOffset(body, 10), { groupId: "1" });
    expect(removeHighlight(body, "1")).toBe(3);
    expect(serializeXhtml(doc)).toBe(src);
  });

  it("反复划-删 100 次不会在 DOM 里堆积碎片", () => {
    const src = wrap(`<p>这段话讲了重要概念，然后继续说下去还有更多内容在后面</p>`);
    const doc = parseXhtml(src);
    const body = bodyOf(doc);
    for (let i = 0; i < 100; i++) {
      applyHighlight(resolveOffset(body, 3), resolveOffset(body, 11), { groupId: `g${i}` });
      removeHighlight(body, `g${i}`);
    }
    expect(serializeXhtml(doc)).toBe(src);
    expect(allTextNodes(body).length).toBe(1); // 碎片全部合并回一个节点
  });

  it("EPUB 2 导出物只带 class token、没有 data-hl，同样能按组删除", () => {
    // 回归用例：removeHighlight 早先只认 data-hl，导致「索引读得出、却删不掉」。
    // groupId 特意带星平面字符，顺带盯住 token 的码点编解码。
    const src = wrap(`<p>这段话讲了<em>重要概念</em>，然后继续说</p>`);
    const doc = parseXhtml(src);
    const body = bodyOf(doc);
    const groupId = "重点💡-7";
    const applied = applyHighlight(resolveOffset(body, 4), resolveOffset(body, 10), { groupId });

    // 模拟 export.ts 的 downgradeEpub2Notes：data-hl 换成可逆 class token
    for (const span of Array.from(doc.getElementsByTagName("span")) as unknown as Element[]) {
      if (span.getAttribute("data-hl") !== groupId) continue;
      span.setAttribute("class", `${MARK.HL_CLASS} ${epub2GroupClassToken(groupId)}`);
      span.removeAttribute("data-hl");
    }

    expect(removeHighlight(body, groupId)).toBe(applied.spans.length);
    expect(serializeXhtml(doc)).toBe(src);
  });
});

// ---------------------------------------------------------------------------
// 颜色分级
// ---------------------------------------------------------------------------

describe("颜色词汇表", () => {
  it("色名与 class token 双向对得上", () => {
    for (const color of HL_COLORS) {
      expect(hlColorClass(color)).toBe(`nt-hl-${color}`);
      expect(isHlColorClass(hlColorClass(color))).toBe(true);
      expect(hlColorFromClasses([MARK.HL_CLASS, hlColorClass(color)])).toBe(color);
    }
    expect(DEFAULT_HL_COLOR).toBe("amber");
  });

  it("没有颜色 token 时返回 null——那是「未选过色」，不是错误", () => {
    expect(hlColorFromClasses([MARK.HL_CLASS])).toBeNull();
    expect(hlColorFromClasses([])).toBeNull();
  });

  it("★ EPUB 2 的组 id token 不能被误判成颜色", () => {
    // nt-hl-group-… 与 nt-hl-<色名> 共享 `nt-hl-` 前缀。
    // 如果实现是「剥掉前缀再看剩下什么」，组 id 就会落进颜色判定的射程里。
    const token = epub2GroupClassToken("重点💡-7");
    expect(token.startsWith("nt-hl-")).toBe(true); // 前提成立，这条用例才有意义
    expect(isHlColorClass(token)).toBe(false);
    expect(hlColorFromClasses([MARK.HL_CLASS, token])).toBeNull();
  });

  it("闭集：书里碰巧存在的 nt-hl-* 一律不算颜色", () => {
    expect(hlColorFromClasses(["nt-hl-foo"])).toBeNull();
    expect(hlColorFromClasses(["nt-hl-"])).toBeNull();
    expect(hlColorFromClasses(["nt-hl-AMBER"])).toBeNull(); // 大小写敏感
  });

  it("isHlColor 只放行已知色名——wire 与 index.json 上的值都不可信", () => {
    expect(isHlColor("sky")).toBe(true);
    expect(isHlColor("purple")).toBe(false);
    expect(isHlColor("")).toBe(false);
    expect(isHlColor(undefined)).toBe(false);
    expect(isHlColor(7)).toBe(false);
    // 拼进 class 名之前必须挡住这种
    expect(isHlColor("amber nt-evil")).toBe(false);
  });
});

describe("带色高亮", () => {
  const src = wrap(`<p>这段话讲了<em>重要概念</em>，然后继续说</p>`);

  it("★ 跨元素切出的每一个 span 都要带上颜色，不能只给第一个", () => {
    const doc = parseXhtml(src);
    const body = bodyOf(doc);
    const applied = applyHighlight(resolveOffset(body, 4), resolveOffset(body, 10), {
      groupId: "g1",
      extraClass: hlColorClass("sky"),
    });

    expect(applied.spans.length).toBeGreaterThan(1); // 前提：确实被切成了多段
    for (const span of applied.spans) {
      const classes = (span.getAttribute("class") ?? "").split(/\s+/);
      expect(classes).toContain(MARK.HL_CLASS);
      expect(classes).toContain(hlColorClass("sky"));
    }
  });

  it("不传颜色时一个多余的 class 都不加（老行为逐字不变）", () => {
    const doc = parseXhtml(src);
    const body = bodyOf(doc);
    const applied = applyHighlight(resolveOffset(body, 4), resolveOffset(body, 10), {
      groupId: "g1",
    });
    for (const span of applied.spans) {
      expect(span.getAttribute("class")).toBe(MARK.HL_CLASS);
    }
    expect(highlightColorOf(body, "g1")).toBeNull();
  });

  it("颜色不影响零篡改断言——它只是 class，一个字符都没动", () => {
    const doc = parseXhtml(src);
    const body = bodyOf(doc);
    applyHighlight(resolveOffset(body, 4), resolveOffset(body, 10), {
      groupId: "g1",
      extraClass: hlColorClass("mint"),
    });
    expect(assertBodyUnchanged(src, serializeXhtml(doc)).ok).toBe(true);
  });
});

describe("setHighlightColor", () => {
  const src = wrap(`<p>这段话讲了<em>重要概念</em>，然后继续说</p>`);

  function marked(color?: "amber" | "rose" | "sky" | "mint"): { doc: Document; body: Element } {
    const doc = parseXhtml(src);
    const body = bodyOf(doc);
    applyHighlight(resolveOffset(body, 4), resolveOffset(body, 10), {
      groupId: "g1",
      ...(color ? { extraClass: hlColorClass(color) } : {}),
    });
    return { doc, body };
  }

  it("★ 改的是整组，不是第一个 span", () => {
    const { body } = marked("sky");
    const changed = setHighlightColor(body, "g1", "rose");
    expect(changed).toBeGreaterThan(1);
    expect(highlightColorOf(body, "g1")).toBe("rose");

    for (const span of Array.from(body.getElementsByTagName("span")) as unknown as Element[]) {
      const classes = (span.getAttribute("class") ?? "").split(/\s+/);
      expect(classes).toContain(hlColorClass("rose"));
      expect(classes).not.toContain(hlColorClass("sky")); // 旧色必须被换掉，不是叠加
    }
  });

  it("给从未选过色的高亮上色", () => {
    const { body } = marked();
    expect(highlightColorOf(body, "g1")).toBeNull();
    setHighlightColor(body, "g1", "amber");
    expect(highlightColorOf(body, "g1")).toBe("amber");
  });

  it("★ 传 null 抹掉 token，精确回到「没有颜色」而不是默认色的 token", () => {
    // 这条是给**回滚**用的：写盘被拒时要把 DOM 还原到改动前的样子，
    // 「本来就没有 token」同样是一种必须能精确恢复的状态。
    const { doc, body } = marked();
    const before = serializeXhtml(doc);

    setHighlightColor(body, "g1", "mint");
    expect(highlightColorOf(body, "g1")).toBe("mint");

    setHighlightColor(body, "g1", null);
    expect(highlightColorOf(body, "g1")).toBeNull();
    expect(serializeXhtml(doc)).toBe(before); // 逐字还原
  });

  it("只动颜色 token，书里原有的 class 原样保留", () => {
    const { body } = marked("sky");
    const first = (body.getElementsByTagName("span")[0] as unknown as Element);
    first.setAttribute("class", `${first.getAttribute("class")} publisher-thing`);

    setHighlightColor(body, "g1", "rose");
    const classes = (first.getAttribute("class") ?? "").split(/\s+/);
    expect(classes).toContain("publisher-thing");
    expect(classes).toContain(MARK.HL_CLASS);
    expect(classes).toContain(hlColorClass("rose"));
  });

  it("EPUB 2 导出物只带 class token、没有 data-hl，同样能改色", () => {
    const doc = parseXhtml(src);
    const body = bodyOf(doc);
    const groupId = "重点💡-7";
    applyHighlight(resolveOffset(body, 4), resolveOffset(body, 10), { groupId });

    for (const span of Array.from(doc.getElementsByTagName("span")) as unknown as Element[]) {
      if (span.getAttribute("data-hl") !== groupId) continue;
      span.setAttribute("class", `${MARK.HL_CLASS} ${epub2GroupClassToken(groupId)}`);
      span.removeAttribute("data-hl");
    }

    expect(setHighlightColor(body, groupId, "mint")).toBeGreaterThan(0);
    expect(highlightColorOf(body, groupId)).toBe("mint");
    // 组 id token 不能被当成颜色误删，否则这一组就再也认不回来了
    for (const span of Array.from(body.getElementsByTagName("span")) as unknown as Element[]) {
      expect(span.getAttribute("class")).toContain(epub2GroupClassToken(groupId));
    }
  });

  it("找不到这一组时返回 0，不抛错", () => {
    const { body } = marked("sky");
    expect(setHighlightColor(body, "不存在的组", "rose")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 模糊测试：拿真书来锤
// ---------------------------------------------------------------------------

/** 确定性 PRNG（xorshift32）。用固定种子，失败可复现 */
function makeRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}

async function loadSampleChapters(limit: number): Promise<Array<{ name: string; xhtml: string }>> {
  const zip = await JSZip.loadAsync(readFileSync(SAMPLE_EPUB));
  const names = Object.keys(zip.files)
    .filter((n) => !zip.files[n]!.dir && /\.x?html?$/i.test(n))
    .sort();
  const out: Array<{ name: string; xhtml: string }> = [];
  for (const name of names) {
    const xhtml = await zip.file(name)!.async("string");
    // 跳过几乎没有正文的页（封面、空白页），它们提供不了有效的随机区间
    if (xhtml.length < 800) continue;
    out.push({ name, xhtml });
    if (out.length >= limit) break;
  }
  return out;
}

const hasSample = existsSync(SAMPLE_EPUB);

describe.skipIf(!hasSample)("模糊测试 —— 真书 ×《Java并发编程的艺术》", () => {
  it("单次随机选区 × 500：每次都必须正文零篡改", async () => {
    const chapters = await loadSampleChapters(20);
    expect(chapters.length).toBeGreaterThan(0);

    const rng = makeRng(20260727);
    let applied = 0;
    let skippedWhitespace = 0;

    for (let i = 0; i < 500; i++) {
      const ch = chapters[Math.floor(rng() * chapters.length)]!;
      const doc = parseXhtml(ch.xhtml);
      const body = bodyOf(doc);
      const total = allTextNodes(body).reduce((n, t) => n + t.data.length, 0);
      if (total < 20) continue;

      const a = Math.floor(rng() * total);
      const len = 1 + Math.floor(rng() * Math.min(300, total - a));
      if (len <= 0) continue;

      try {
        applyHighlight(resolveOffset(body, a), resolveOffset(body, a + len), { groupId: `g${i}` });
      } catch (err) {
        // 只选中空白是合法的拒绝，其余异常都算失败
        if (err instanceof Error && err.message.includes("空白")) {
          skippedWhitespace++;
          continue;
        }
        throw new Error(`${ch.name} [${a}, ${a + len}) 抛错: ${(err as Error).message}`);
      }

      const r = assertBodyUnchanged(ch.xhtml, serializeXhtml(doc));
      if (!r.ok) {
        throw new Error(`${ch.name} 在 [${a}, ${a + len}) 划重点后正文被改动:\n${r.detail}`);
      }
      applied++;
    }

    expect(applied).toBeGreaterThan(400);
    console.log(`  ✓ 成功高亮 ${applied} 次，纯空白选区拒绝 ${skippedWhitespace} 次`);
  });

  it("累积随机选区：一章内连划 200 处，正文仍然零篡改", async () => {
    const chapters = await loadSampleChapters(30);
    // 挑正文最长的一章，最接近真实的精读场景
    const ch = chapters.reduce((a, b) => (b.xhtml.length > a.xhtml.length ? b : a));

    const doc = parseXhtml(ch.xhtml);
    const body = bodyOf(doc);
    const total = allTextNodes(body).reduce((n, t) => n + t.data.length, 0);

    const rng = makeRng(42);
    let ok = 0;
    let overlapped = 0;

    for (let i = 0; i < 200; i++) {
      const a = Math.floor(rng() * total);
      const len = 1 + Math.floor(rng() * 80);
      if (a + len >= total) continue;
      try {
        applyHighlight(resolveOffset(body, a), resolveOffset(body, a + len), { groupId: `g${i}` });
        ok++;
      } catch (err) {
        if (err instanceof OverlapError) {
          overlapped++;
          continue;
        }
        if (err instanceof Error && err.message.includes("空白")) continue;
        throw err;
      }
      const r = assertBodyUnchanged(ch.xhtml, serializeXhtml(doc));
      if (!r.ok) throw new Error(`第 ${i} 次高亮后正文被改动:\n${r.detail}`);
    }

    console.log(`  ✓ ${ch.name}: 累积 ${ok} 处高亮，拒绝重叠 ${overlapped} 次`);
    expect(ok).toBeGreaterThan(20);
  });

  it("全书逐章往返：每章划一处再删掉，必须完全还原", async () => {
    const chapters = await loadSampleChapters(60);
    const rng = makeRng(7);
    let checked = 0;

    for (const ch of chapters) {
      const doc = parseXhtml(ch.xhtml);
      const body = bodyOf(doc);
      const total = allTextNodes(body).reduce((n, t) => n + t.data.length, 0);
      if (total < 50) continue;

      const a = Math.floor(rng() * (total - 40));
      try {
        applyHighlight(resolveOffset(body, a), resolveOffset(body, a + 30), { groupId: "x" });
      } catch (err) {
        if (err instanceof Error && err.message.includes("空白")) continue;
        throw err;
      }
      removeHighlight(body, "x");

      const after = serializeXhtml(doc);
      const r = assertBodyUnchanged(ch.xhtml, after);
      if (!r.ok) throw new Error(`${ch.name} 划完再删没有还原:\n${r.detail}`);
      checked++;
    }

    console.log(`  ✓ ${checked} 章往返通过`);
    expect(checked).toBeGreaterThan(10);
  });
});

// ---------------------------------------------------------------------------
// ★ 模糊测试：允许相交的随机区间
// ---------------------------------------------------------------------------

describe("★ 重叠模糊测试 —— 随机相交区间", () => {
  // 这一组才是「不会静默错位」的真正证据。
  //
  // DESIGN.md §10 记着 M2 拒绝重叠高亮的理由是「避免复杂区间合并导致静默错位」——
  // 坏了不报错，只会让某处重点悄悄指到别的地方。手写用例只能覆盖想得到的情况；
  // 交叠的 bug 恰恰藏在想不到的地方（两组同起点、内层正好贴着外层边界、
  // 后划的那组被切成三截……）。
  //
  // 做法：随机划一堆**允许相交**的区间，每划一次都断言
  //   ① 剥离标记后正文与原文逐字相同
  //   ② 重建出的每一组区间，与施加时记录的期望值完全一致

  const BODY = "这段话讲了重要概念，然后继续说下去，后面还有更多内容可以拿来划重点。";
  const src = wrap(`<p>${BODY}</p>`);

  /** 确定性 PRNG（xorshift32）。固定种子，失败可复现 */
  function rng(seed: number): () => number {
    let s = seed >>> 0 || 1;
    return () => {
      s ^= s << 13; s >>>= 0;
      s ^= s >>> 17;
      s ^= s << 5; s >>>= 0;
      return s / 0x100000000;
    };
  }

  it("★ 200 轮随机相交，区间与引文一次都不能错", () => {
    let checked = 0;
    let overlaps = 0;

    for (let seed = 1; seed <= 200; seed++) {
      const random = rng(seed);
      const doc = parseXhtml(src);
      const body = bodyOf(doc);
      /** groupId → 期望区间 */
      const expected = new Map<string, [number, number]>();

      // 每轮划 2~4 处，区间随机、允许相交
      const count = 2 + Math.floor(random() * 3);
      for (let i = 0; i < count; i++) {
        const from = Math.floor(random() * (BODY.length - 2));
        const len = 1 + Math.floor(random() * Math.min(12, BODY.length - from - 1));
        const to = from + len;
        const groupId = `g${seed}-${i}`;

        try {
          applyHighlight(resolveOffset(body, from), resolveOffset(body, to), { groupId });
        } catch (err) {
          // 叠太深被拒是预期行为；被拒的那一组不该出现在重建结果里
          expect(err).toBeInstanceOf(OverlapError);
          continue;
        }
        // 记录期望值前先确认它确实与已有区间相交过（统计用）
        for (const [, [ps, pe]] of expected) {
          if (from < pe && ps < to) { overlaps++; break; }
        }
        expected.set(groupId, [from, to]);
      }

      const out = serializeXhtml(doc);

      // ① 正文零篡改
      const integrity = assertBodyUnchanged(src, out);
      expect(integrity.ok, `seed ${seed}: ${integrity.detail}`).toBe(true);

      // ② 每一组的区间与引文都必须对得上
      const { annotations, warnings } = extractAnnotations(out, "c.html", TS);
      expect(warnings, `seed ${seed} 不该有 warning`).toEqual([]);
      expect(annotations.length, `seed ${seed} 组数不符`).toBe(expected.size);

      for (const a of annotations) {
        const want = expected.get(a.id);
        expect(want, `seed ${seed}: 冒出了没划过的组 ${a.id}`).toBeDefined();
        const pos = a.target.selector.find((s) => s.type === "TextPositionSelector") as
          | { start: number; end: number };
        const quote = a.target.selector.find((s) => s.type === "TextQuoteSelector") as
          | { exact: string };
        expect([pos.start, pos.end], `seed ${seed} 组 ${a.id} 区间错位`).toEqual(want);
        expect(quote.exact, `seed ${seed} 组 ${a.id} 引文错位`).toBe(
          BODY.slice(want![0], want![1]),
        );
        checked++;
      }
    }

    // 前提校验：这轮跑下来必须**真的**产生过相交，否则等于什么都没测
    expect(overlaps, "随机区间从未相交，这组测试没有意义").toBeGreaterThan(20);
    expect(checked, "检查到的组数太少，覆盖不足").toBeGreaterThan(300);
  });
});
