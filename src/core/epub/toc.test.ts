import { describe, expect, it } from "vitest";
import { hrefPath, parseNav, parseNcx } from "./toc.js";

describe("TOC href 解码边界", () => {
  it("NCX 保留 URI encoding，交给路径层统一解码一次", () => {
    const entries = parseNcx(`<?xml version="1.0"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/2005-1/"><navMap>
  <navPoint id="n1"><navLabel><text>百分号章节</text></navLabel>
    <content src="Text/%2520.xhtml#part%201"/>
  </navPoint>
</navMap></ncx>`);

    expect(entries[0]?.href).toBe("Text/%2520.xhtml#part%201");
    expect(hrefPath(entries[0]!.href)).toBe("Text/%2520.xhtml");
  });

  it("EPUB 3 nav 同样不在解析层提前 decode", () => {
    const entries = parseNav(`<?xml version="1.0"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body><nav epub:type="toc"><ol><li>
    <a href="Text/%2520.xhtml#part%201">百分号章节</a>
  </li></ol></nav></body>
</html>`);

    expect(entries[0]?.href).toBe("Text/%2520.xhtml#part%201");
  });

  it("EPUB 3 nav 不把 foreign namespace 的 epub:type 当成 toc", () => {
    const entries = parseNav(`<?xml version="1.0"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <nav xmlns:epub="urn:foreign" epub:type="toc"><ol><li>
      <a href="decoy.xhtml">假目录</a>
    </li></ol></nav>
    <nav epub:type="toc"><ol><li>
      <a href="real.xhtml">真实目录</a>
    </li></ol></nav>
  </body>
</html>`);

    expect(entries.map((entry) => entry.href)).toEqual(["real.xhtml"]);
  });
});
