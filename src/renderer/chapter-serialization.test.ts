import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { XMLSerializer as XmldomXMLSerializer } from "@xmldom/xmldom";
import { parseXhtml, serializeXhtml } from "../core/epub/integrity.js";
import { serializeChapterDocument } from "./chapter-serialization.js";

const XML_SERIALIZER_DESCRIPTOR = Object.getOwnPropertyDescriptor(globalThis, "XMLSerializer");

beforeAll(() => {
  Object.defineProperty(globalThis, "XMLSerializer", {
    configurable: true,
    writable: true,
    value: XmldomXMLSerializer,
  });
});

afterAll(() => {
  if (XML_SERIALIZER_DESCRIPTOR) {
    Object.defineProperty(globalThis, "XMLSerializer", XML_SERIALIZER_DESCRIPTOR);
  } else {
    Reflect.deleteProperty(globalThis, "XMLSerializer");
  }
});

const CHAPTER = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>Serialization</title>
    <style id="publisher-style" type="text/css">.chapter { color: navy; }</style>
    <style id="nt-reader-style" type="text/css">.same-id-publisher-style { color: green; }</style>
    <style id="nt-runtime-reader-style" data-nt-transient="reader-style" type="text/css">.nt-active { color: gold; }</style>
  </head>
  <body class="book nt-code-reader nt-active" data-nt-decorated="body" style="margin: 1em">
    <p id="mixed" class="chapter nt-code-inline nt-active" data-nt-decorated="p" style="font-style: italic">Intro</p>
    <pre id="code" class="source nt-code nt-code-java" data-nt-decorated="1" style="white-space: pre"><span class="nt-d-kw">public</span> <span class="nt-d-type">Book</span></pre>
    <p><span id="highlight" class="nt-hl nt-active" data-nt-id="hl-1" style="background: yellow">kept highlight</span></p>
    <sup id="reference" class="nt-ref" data-nt-id="note-1">1</sup>
    <aside id="note" class="nt-note" data-nt-id="note-1" style="border: 0">kept note</aside>
  </body>
</html>`;

describe("serializeChapterDocument", () => {
  it("剥掉历史泄漏的阅读器样式，但保留 id 撞车的出版商样式", () => {
    // 真实案例：旧版 injectStyle 注入时还没有所有权标记，整段阅读器 CSS 被写进了书。
    // 其中 `.nt-note { display: none }` 会让用户自己的批注在导出的书里隐形。
    const leaked = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>t</title>
    <style id="nt-reader-style" type="text/css">
      .nt-hl { background: linear-gradient(transparent 58%, #ffe58f 58%); }
      .nt-ref { text-decoration: none; }
      .nt-note { display: none; }
      body { max-width: 42em; margin: 0 auto; }
    </style>
    <style id="publisher-style" type="text/css">.chapter { color: navy; }</style>
  </head>
  <body><p>正文</p><aside class="nt-note" id="note-1">我的批注</aside></body>
</html>`;

    const output = serializeChapterDocument(parseXhtml(leaked));

    expect(output).not.toContain("nt-reader-style");
    expect(output).not.toContain("max-width: 42em");
    expect(output).not.toContain("display: none");
    // 出版商样式与用户批注都必须留下
    expect(output).toContain("color: navy");
    expect(output).toContain("我的批注");
    expect(output).toContain("正文");
  });

  it("内容不含 app 私有选择器时，即便 id 撞车也不动它", () => {
    const innocent = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>t</title>
    <style id="nt-reader-style" type="text/css">.some-publisher-thing { color: red; }</style>
  </head>
  <body><p>正文</p></body>
</html>`;

    const output = serializeChapterDocument(parseXhtml(innocent));
    expect(output).toContain("some-publisher-thing");
    expect(output).toContain("nt-reader-style");
  });

  it("只命中一个私有选择器不算泄漏——避免误伤", () => {
    const oneHit = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>t</title>
    <style id="nt-reader-style" type="text/css">.nt-hl { color: red; }</style>
  </head>
  <body><p>正文</p></body>
</html>`;

    expect(serializeChapterDocument(parseXhtml(oneHit))).toContain("nt-reader-style");
  });

  it("cleans a clone and leaves the live document byte-for-byte unchanged", () => {
    const doc = parseXhtml(CHAPTER);
    const liveBefore = serializeXhtml(doc);

    const output = serializeChapterDocument(doc);

    expect(serializeXhtml(doc)).toBe(liveBefore);
    expect(output).not.toContain("nt-runtime-reader-style");
    expect(output).not.toContain("data-nt-transient");
    expect(output).not.toContain("data-nt-decorated");
    expect(output).not.toMatch(/class="[^"]*nt-code/);
    expect(output).not.toMatch(/class="[^"]*nt-active/);
    expect(output).not.toContain("nt-d-");
    expect(output).toContain("public Book");
  });

  it("preserves annotations and publisher-owned classes, styles, and style elements", () => {
    const output = serializeChapterDocument(parseXhtml(CHAPTER));
    const clean = parseXhtml(output);

    const publisherStyle = clean.getElementById("publisher-style")!;
    expect(publisherStyle.textContent).toContain("color: navy");
    expect(clean.getElementById("nt-reader-style")!.textContent).toContain("same-id-publisher-style");

    const body = clean.getElementsByTagName("body")[0]!;
    expect(body.getAttribute("class")).toBe("book");
    expect(body.getAttribute("style")).toBe("margin: 1em");

    const mixed = clean.getElementById("mixed")!;
    expect(mixed.getAttribute("class")).toBe("chapter");
    expect(mixed.getAttribute("style")).toBe("font-style: italic");

    const code = clean.getElementById("code")!;
    expect(code.getAttribute("class")).toBe("source");
    expect(code.getAttribute("style")).toBe("white-space: pre");
    expect(code.textContent).toBe("public Book");
    expect(code.getElementsByTagName("span")).toHaveLength(0);

    const highlight = clean.getElementById("highlight")!;
    expect(highlight.getAttribute("class")).toBe("nt-hl");
    expect(highlight.getAttribute("data-nt-id")).toBe("hl-1");
    expect(highlight.getAttribute("style")).toBe("background: yellow");

    expect(clean.getElementById("reference")!.getAttribute("class")).toBe("nt-ref");
    expect(clean.getElementById("note")!.getAttribute("class")).toBe("nt-note");
    expect(clean.getElementById("note")!.textContent).toBe("kept note");
  });

  it("★ 颜色 class 必须活到盘上——它是书的内容，不是阅读器装饰", () => {
    // 与 nt-active / nt-code* 形成对照：那两类是「妆」，写盘前要卸掉；
    // 颜色是用户的分级意图，跟 nt-hl 本身一样是书的一部分。
    // 命名要是撞上 nt-code 前缀，这里就会当场变红。
    const src = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body>
<p><span id="c1" class="nt-hl nt-hl-sky nt-active" data-hl="g1">上色的重点</span></p>
<pre id="p1" class="nt-code nt-code-java" data-nt-decorated="1"><span id="c2" class="nt-hl nt-hl-mint" data-hl="g2">代码里的重点</span></pre>
</body></html>`;

    const clean = parseXhtml(serializeChapterDocument(parseXhtml(src)));

    // 正文里：颜色留下，激活态被卸掉
    const inText = (clean.getElementById("c1")!.getAttribute("class") ?? "").split(/\s+/);
    expect(inText).toContain("nt-hl");
    expect(inText).toContain("nt-hl-sky");
    expect(inText).not.toContain("nt-active");

    // 代码块里：颜色同样留下，而 pre 上的 nt-code* 装饰被卸掉
    const inCode = (clean.getElementById("c2")!.getAttribute("class") ?? "").split(/\s+/);
    expect(inCode).toContain("nt-hl");
    expect(inCode).toContain("nt-hl-mint");

    const pre = clean.getElementById("p1")!;
    expect(pre.getAttribute("class")).toBeFalsy();
    expect(pre.getAttribute("data-nt-decorated")).toBeFalsy();
  });

  it("keeps the XML declaration and the original document type", () => {
    const output = serializeChapterDocument(parseXhtml(CHAPTER));

    expect(output).toMatch(/^<\?xml version="1\.0" encoding="utf-8"\?>\n/);
    expect(output).toContain(
      '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">\n',
    );
  });

  it("is stable across repeated serialization of the same live document", () => {
    const doc = parseXhtml(CHAPTER);
    const liveBefore = serializeXhtml(doc);

    const first = serializeChapterDocument(doc);
    const second = serializeChapterDocument(doc);
    const third = serializeChapterDocument(doc);

    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(serializeXhtml(doc)).toBe(liveBefore);
  });
});
