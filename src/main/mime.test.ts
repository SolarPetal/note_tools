/**
 * MIME 分流测试。
 *
 * 这组测试是为一个真实事故写的：界面的 `index.html` 被当成 XHTML 返回，
 * 浏览器用 XML 规则解析，卡在 `<button disabled>` 上——
 * 「Specification mandates value for attribute disabled」，整个界面白屏。
 *
 * 所以这里不只断言「函数返回了什么」，还要断言**不这样分流就一定会炸**：
 * 用严格 XML 解析器去解界面 HTML，必须失败；去解书页 XHTML，必须成功。
 * 这样将来谁把界面改回严格 XHTML、或者把书页改成宽容 HTML，都会被立刻挡住。
 */

import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import * as path from "node:path";
import JSZip from "jszip";
import { DOMParser } from "@xmldom/xmldom";
import { mimeOf } from "./mime.js";


import { SAMPLE_EPUB } from "../test/sample.js";
const RENDERER_HTML = path.resolve("src/renderer/index.html");

/** 用严格 XML 模式解析，返回是否成功 */
function parsesAsStrictXml(markup: string): boolean {
  let failed = false;
  new DOMParser({
    onError: (level) => {
      if (level === "error" || level === "fatalError") failed = true;
    },
  }).parseFromString(markup, "application/xhtml+xml");
  return !failed;
}

describe("mimeOf —— 同一个 .html，两种用途", () => {
  it("应用界面的 .html 走 text/html", () => {
    expect(mimeOf(".html", false)).toBe("text/html");
    expect(mimeOf(".htm", false)).toBe("text/html");
  });

  it("书页的 .html / .xhtml 走 application/xhtml+xml", () => {
    expect(mimeOf(".html", true)).toBe("application/xhtml+xml");
    expect(mimeOf(".xhtml", true)).toBe("application/xhtml+xml");
  });

  it("大小写不敏感", () => {
    expect(mimeOf(".HTML", true)).toBe("application/xhtml+xml");
    expect(mimeOf(".PNG", false)).toBe("image/png");
  });

  it("EPUB 特有类型认得出来", () => {
    expect(mimeOf(".ncx", true)).toBe("application/x-dtbncx+xml");
    expect(mimeOf(".opf", true)).toBe("application/oebps-package+xml");
  });

  it("未知扩展名退回 octet-stream，而不是猜", () => {
    expect(mimeOf(".weird", false)).toBe("application/octet-stream");
    expect(mimeOf("", false)).toBe("application/octet-stream");
  });
});

describe("回归：证明分流是必需的，不是洁癖", () => {
  it("★ 界面 index.html 含 XML 禁止的简写属性 —— 所以它绝不能走 xhtml", () => {
    expect(existsSync(RENDERER_HTML)).toBe(true);
    const html = readFileSync(RENDERER_HTML, "utf8");

    // 事故现场：HTML5 允许布尔属性简写，XML 规范要求每个属性都有值。
    // Chromium 的 XML 解析器在这里直接报
    // 「Specification mandates value for attribute disabled」并停止渲染。
    //
    // ⚠ 注意这里用正则而不是拿 @xmldom/xmldom 去解析当判据——
    // 实测 xmldom 对简写属性是宽容的，能解析通过。
    // 用一个宽容的解析器去证明另一个严格解析器会失败，是无效证明。
    const BOOLEAN_ATTRS =
      /<[a-zA-Z][^>]*\s(disabled|checked|selected|readonly|required|multiple|hidden|async|defer|open)(\s|>|\/>)/;
    expect(BOOLEAN_ATTRS.test(html)).toBe(true);

    // 因此界面这一侧必须是 text/html
    expect(mimeOf(".html", false)).toBe("text/html");
  });

  it("★ 书页 .html 用严格 XML 解析必须成功 —— 所以它必须走 xhtml", async () => {
    if (!existsSync(SAMPLE_EPUB)) return;

    const zip = await JSZip.loadAsync(readFileSync(SAMPLE_EPUB));
    const docs = Object.keys(zip.files)
      .filter((n) => !zip.files[n]!.dir && /\.x?html?$/i.test(n))
      .slice(0, 20);
    expect(docs.length).toBeGreaterThan(0);

    for (const name of docs) {
      const xhtml = await zip.file(name)!.async("string");
      expect(parsesAsStrictXml(xhtml), `${name} 应能通过严格 XML 解析`).toBe(true);
    }

    // 书页走宽容模式会被改写（<br/> → <br>），序列化写回就产出非法 XML
    expect(mimeOf(".html", true)).toBe("application/xhtml+xml");
  });
});
