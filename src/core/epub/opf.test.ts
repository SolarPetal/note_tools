import { describe, expect, it } from "vitest";
import { EpubPathError } from "./paths.js";
import { parseOpf, resolveHref, spineHrefs } from "./opf.js";

function opfWithHref(href: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>测试书</dc:title>
    <dc:identifier>book-id</dc:identifier>
  </metadata>
  <manifest><item id="chapter" href="${href}" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="chapter"/></spine>
</package>`;
}

describe("parseOpf —— manifest URI path", () => {
  it("href 只解码一次", () => {
    expect(parseOpf(opfWithHref("Text/%E7%AC%AC%201%E7%AB%A0.xhtml")).manifest[0]?.href).toBe(
      "Text/第 1章.xhtml",
    );
    expect(parseOpf(opfWithHref("Text/%252e%252e.xhtml")).manifest[0]?.href).toBe(
      "Text/%2e%2e.xhtml",
    );
  });

  it.each(["Text/%2Fsecret.xhtml", "Text/%5Csecret.xhtml", "Text/%ZZ.xhtml"])(
    "拒绝有歧义或非法编码：%s",
    (href) => {
      expect(() => parseOpf(opfWithHref(href))).toThrow(EpubPathError);
    },
  );

  it("保留 EPUB 3 remote manifest resource，但不把它映射到 workspace", () => {
    const opf = parseOpf(opfWithHref("https://cdn.example.com/font.woff2"));
    expect(opf.manifest[0]).toMatchObject({
      href: "https://cdn.example.com/font.woff2",
      remote: true,
    });
    expect(() => resolveHref("OPS/package.opf", opf.manifest[0]!.href)).toThrow(
      EpubPathError,
    );
    expect(() => spineHrefs(opf)).toThrow(/spine 不能引用远程资源/);
  });
});

describe("resolveHref —— 包根边界", () => {
  it("允许合法的 parent reference", () => {
    expect(resolveHref("OPS/package.opf", "../Text/ch.xhtml")).toBe("Text/ch.xhtml");
    expect(resolveHref("OPS/package.opf", "./Text/../ch.xhtml")).toBe("OPS/ch.xhtml");
  });

  it.each(["../../escape.xhtml", "/escape.xhtml", "C:/escape.xhtml", "..\\escape.xhtml"])(
    "拒绝越根、absolute 或反斜杠：%s",
    (href) => {
      expect(() => resolveHref("OPS/package.opf", href)).toThrow(EpubPathError);
    },
  );
});
