/**
 * MIME 判定。
 *
 * ## 为什么单独成文件
 *
 * 因为它踩过一次雷，值得被单测钉住。
 *
 * `.html` 这个扩展名在本项目里有**两种截然不同的用途**：
 *   - 界面自己的 `renderer/index.html` —— HTML5，有 `disabled` 这类简写属性
 *   - 书里的内容文档（EPUB 2 常用 `.html` 而非 `.xhtml`）—— 严格 XHTML
 *
 * 一律按 `application/xhtml+xml` 返回，界面会被 XML 解析器卡死在第一个简写属性上；
 * 一律按 `text/html` 返回，书页会被宽容模式改写（`<br/>` → `<br>`），
 * 我们改完 DOM 序列化写回就产出非法 XML——静默毁书。
 *
 * 所以必须**按用途分流**，而不是按扩展名。
 */

const TABLE: Record<string, string> = {
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ncx": "application/x-dtbncx+xml",
  ".opf": "application/oebps-package+xml",
  ".txt": "text/plain",
};

const MARKUP = new Set([".html", ".htm", ".xhtml"]);

/**
 * @param ext 小写扩展名，含点，如 `.html`
 * @param asXhtml true = 书页（严格 XML）；false = 应用界面（HTML5）
 */
export function mimeOf(ext: string, asXhtml: boolean): string {
  const e = ext.toLowerCase();
  if (MARKUP.has(e)) {
    return asXhtml ? "application/xhtml+xml" : "text/html";
  }
  return TABLE[e] ?? "application/octet-stream";
}
