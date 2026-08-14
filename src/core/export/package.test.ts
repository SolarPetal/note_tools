import { DOMParser } from "@xmldom/xmldom";
import { describe, expect, it } from "vitest";
import { EPUB_OPS_NS, XHTML_NS } from "../epub/marks.js";
import { flattenToc, hrefPath, parseNav, parseNcx, type TocEntry } from "../epub/toc.js";
import {
  HIGHLIGHTS_LABEL,
  upsertHighlightsNavigation,
  type ExportTocKind,
} from "./package.js";

const NCX_NS = "http://www.daisy.org/z3986/2005/ncx/";
const HIGHLIGHTS_PATH = "OPS/note-tools/highlights.xhtml";

describe("upsertHighlightsNavigation", () => {
  it("NCX 按 href 识别自有条目，保留原书同名章节并重排 playOrder", () => {
    const tocPath = "OPS/toc.ncx";
    const source = `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="${NCX_NS}" version="2005-1">
  <navMap>
    <navPoint id="publisher" playOrder="7">
      <navLabel><text>${HIGHLIGHTS_LABEL}</text></navLabel>
      <content src="chapter-2.xhtml"/>
    </navPoint>
    <navPoint id="stale-note-tools" playOrder="11">
      <navLabel><text>旧索引标题</text></navLabel>
      <content src="note-tools/highlights.xhtml#old"/>
    </navPoint>
  </navMap>
</ncx>`;

    const updated = upsertTwice(source, "ncx", tocPath);
    assertPublisherAndGeneratedEntries(flattenToc(parseNcx(updated)));

    const doc = new DOMParser().parseFromString(
      updated,
      "application/xml",
    ) as unknown as Document;
    const points = Array.from(doc.getElementsByTagName("navPoint")) as unknown as Element[];
    const playOrders = points.map((point) => point.getAttribute("playOrder"));
    expect(playOrders).toEqual(["1", "2"]);
    expect(new Set(playOrders).size).toBe(playOrders.length);
  });

  it("EPUB 3 nav 按 href 识别自有条目，保留原书同名章节", () => {
    const tocPath = "OPS/nav.xhtml";
    const source = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="${XHTML_NS}" xmlns:epub="${EPUB_OPS_NS}">
  <body>
    <nav epub:type="toc">
      <ol>
        <li><a href="chapter-2.xhtml">${HIGHLIGHTS_LABEL}</a></li>
        <li><a href="note-tools/highlights.xhtml#old">旧索引标题</a></li>
      </ol>
    </nav>
  </body>
</html>`;

    const updated = upsertTwice(source, "nav", tocPath);
    assertPublisherAndGeneratedEntries(flattenToc(parseNav(updated)));
  });
});

function upsertTwice(xml: string, kind: ExportTocKind, tocPath: string): string {
  const first = upsertHighlightsNavigation(
    xml,
    kind,
    tocPath,
    HIGHLIGHTS_PATH,
  );
  return upsertHighlightsNavigation(first, kind, tocPath, HIGHLIGHTS_PATH);
}

function assertPublisherAndGeneratedEntries(entries: TocEntry[]): void {
  const publisherEntries = entries.filter(
    (entry) => entry.label === HIGHLIGHTS_LABEL && hrefPath(entry.href) === "chapter-2.xhtml",
  );
  const generatedEntries = entries.filter(
    (entry) => hrefPath(entry.href) === "note-tools/highlights.xhtml",
  );

  expect(publisherEntries).toHaveLength(1);
  expect(generatedEntries).toHaveLength(1);
  expect(generatedEntries[0]!.label).toBe(HIGHLIGHTS_LABEL);
}
