/**
 * 代码块 DOM 装饰测试。
 *
 * 这里只有一件事最重要：**装饰不许改文本，卸妆必须完全还原**。
 *
 * 语法高亮往 DOM 里塞了几千个 span，只要有一个地方吞了字符或多吐了字符，
 * 保存时写回书里的内容就变了——而标注是烧在书里的，正文一变，
 * 用户划过的所有重点全部错位。所以真书 202 个代码块要全部跑一遍往返。
 *
 * 切词与语言识别本身的验收在 `src/core/codehl/codehl.test.ts`——那套是**共享**的，
 * 注册表里每种语言自动继承，新增语言不必记得补测试。
 */

import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import JSZip from "jszip";
import { parseXhtml, serializeXhtml } from "../core/epub/integrity.js";
import { decorateAll, undecorate } from "./codeblock.js";


import { SAMPLE_EPUB, hasSample } from "../test/sample.js";
const wrap = (body: string) => `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body>${body}</body></html>`;

// ---------------------------------------------------------------------------

describe("装饰 / 卸妆往返", () => {
  // 同时放代码块与终端块：下面四条断言（textContent 不变、卸妆逐字节还原、
  // 幂等、20 次循环无碎片）因此一次性覆盖两条排版路径。
  const SRC = wrap(
    `<p>正文一段</p>` +
      `<pre>public class A {\n        // 注释\n        String s = "x";\n}</pre>` +
      `<p>正文两段</p>` +
      `<pre>[u@h ~]$ grep -c java dump.txt | sort -u  # 统计\n 39 RUNNABLE\n 21 WAITING</pre>` +
      `<p>正文三段</p>`,
  );

  it("★ 装饰不改变 textContent", () => {
    const doc = parseXhtml(SRC);
    const before = doc.documentElement.textContent;
    decorateAll(doc);
    expect(doc.documentElement.textContent).toBe(before);
  });

  it("★ 卸妆后 DOM 与装饰前逐字节相同", () => {
    const doc = parseXhtml(SRC);
    // 基线取「解析后再序列化」的结果，而不是原始字符串——
    // parse→serialize 本身就不保证逐字节稳定（如 `<img />` 会变成 `<img/>`），
    // 拿原文当基线，测的就成了序列化器的保真度，而不是装饰逻辑。
    const baseline = serializeXhtml(doc);

    decorateAll(doc);
    expect(serializeXhtml(doc)).not.toBe(baseline); // 确实装饰过了
    undecorate(doc.documentElement);
    expect(serializeXhtml(doc)).toBe(baseline);
  });

  it("装饰是幂等的，重复调用不会套娃", () => {
    const doc = parseXhtml(SRC);
    decorateAll(doc);
    const once = serializeXhtml(doc);
    decorateAll(doc);
    decorateAll(doc);
    expect(serializeXhtml(doc)).toBe(once);
  });

  it("装饰-卸妆循环 20 次不留碎片", () => {
    const doc = parseXhtml(SRC);
    const baseline = serializeXhtml(doc);
    for (let i = 0; i < 20; i++) {
      decorateAll(doc);
      undecorate(doc.documentElement);
    }
    expect(serializeXhtml(doc)).toBe(baseline);
  });

  it("语言与排版分别打 class，两者正交", () => {
    const doc = parseXhtml(
      wrap(`<pre>public class A { int x = 1; }</pre><pre>$ ls -al\n$ cat x\n$ echo hi</pre>`),
    );
    decorateAll(doc);
    const [code, term] = Array.from(doc.getElementsByTagName("pre"));

    expect(code!.getAttribute("class")).toContain("nt-code-lang-java");
    expect(code!.getAttribute("class")).toContain("nt-code-wrap");
    expect(term!.getAttribute("class")).toContain("nt-code-lang-shell");
    expect(term!.getAttribute("class")).toContain("nt-code-columns");
  });

  it("shell 块会着色，但文本一字不变", () => {
    const src = wrap(`<pre>$ vmstat 1\n$ ls -al\n$ cat /proc/cpuinfo</pre>`);
    const doc = parseXhtml(src);
    const before = doc.documentElement.textContent;
    decorateAll(doc);
    const pre = doc.getElementsByTagName("pre")[0]!;
    expect(pre.getElementsByTagName("span").length).toBeGreaterThan(0);
    expect(doc.documentElement.textContent).toBe(before);
  });

  it("纯输出块不动内部 DOM——没有提示符行就一个 token 都不产出", () => {
    const src = wrap(
      `<pre> r  b   swpd   free   buff\n 0  0      0 127876 398928\n 0  0      0 127868 398928</pre>`,
    );
    const doc = parseXhtml(src);
    decorateAll(doc);
    const pre = doc.getElementsByTagName("pre")[0]!;
    expect(pre.getAttribute("class")).toContain("nt-code-columns");
    expect(pre.getElementsByTagName("span")).toHaveLength(0);
  });

  it("超过 80 列的保列块会拿到字号档位 class", () => {
    const long = "x".repeat(115);
    const src = wrap(`<pre>$ echo start\n${long}</pre>`);
    const doc = parseXhtml(src);
    decorateAll(doc);
    expect(doc.getElementsByTagName("pre")[0]!.getAttribute("class")).toContain("nt-code-cols-120");
  });

  it("80 列以内不加档位 class——默认字号就装得下", () => {
    const doc = parseXhtml(wrap(`<pre>$ echo hi\nok</pre>`));
    decorateAll(doc);
    expect(doc.getElementsByTagName("pre")[0]!.getAttribute("class")).not.toContain("nt-code-cols-");
  });

  it("折行排版不加档位 class——它本来就不会溢出", () => {
    const long = "x".repeat(150);
    const doc = parseXhtml(wrap(`<pre>public class A { ${long} int x = 1; }</pre>`));
    decorateAll(doc);
    expect(doc.getElementsByTagName("pre")[0]!.getAttribute("class")).not.toContain("nt-code-cols-");
  });
});

// ---------------------------------------------------------------------------

describe.skipIf(!hasSample)("★ 真书 —— 全部 202 个代码块往返", () => {
  it("每一章装饰后 textContent 不变、卸妆后逐字节还原", async () => {
    const zip = await JSZip.loadAsync(readFileSync(SAMPLE_EPUB));
    const names = Object.keys(zip.files)
      .filter((n) => !zip.files[n]!.dir && /\.x?html?$/i.test(n))
      .sort();

    let preCount = 0;
    let decorated = 0;
    const langs: Record<string, number> = {};
    const layouts: Record<string, number> = {};

    for (const name of names) {
      const xhtml = await zip.file(name)!.async("string");
      if (!xhtml.includes("<pre")) continue;

      const doc = parseXhtml(xhtml);
      const textBefore = doc.documentElement.textContent;
      const baseline = serializeXhtml(doc);

      preCount += decorateAll(doc);

      // ① 装饰不改文本
      expect(doc.documentElement.textContent, `${name} 装饰后 textContent 变了`).toBe(textBefore);

      for (const pre of Array.from(doc.getElementsByTagName("pre"))) {
        const cls = pre.getAttribute("class") ?? "";
        const lang = /nt-code-lang-([\w-]+)/.exec(cls)?.[1] ?? "?";
        const layout = /nt-code-(wrap|columns)/.exec(cls)?.[1] ?? "?";
        langs[lang] = (langs[lang] ?? 0) + 1;
        layouts[layout] = (layouts[layout] ?? 0) + 1;
        if (pre.getElementsByTagName("span").length > 0) decorated++;
      }

      // ② 卸妆完全还原（与解析后的基线比，不与原始字节比）
      undecorate(doc.documentElement);
      expect(serializeXhtml(doc), `${name} 卸妆后没还原`).toBe(baseline);
    }

    const pct = Math.round((decorated / preCount) * 100);
    console.log(`  ✓ ${preCount} 个代码块往返通过`);
    console.log(`    语言分布: ${Object.entries(langs).map(([k, v]) => `${k}=${v}`).join("  ")}`);
    console.log(`    排版分布: ${Object.entries(layouts).map(([k, v]) => `${k}=${v}`).join("  ")}`);
    console.log(`    实际着色: ${decorated} / ${preCount}（${pct}%）`);
    expect(preCount).toBe(202);
  });
});
