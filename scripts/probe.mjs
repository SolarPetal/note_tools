/**
 * 样本书体检脚本。
 *
 * 换一本书就跑一次——真实 EPUB 的脏法千奇百怪，
 * 在写算法之前先知道要面对什么，比写完再返工便宜得多。
 *
 * 用法: node scripts/probe.mjs "<path-to.epub>"
 */

import { promises as fs } from "node:fs";
import JSZip from "jszip";
import { DOMParser } from "@xmldom/xmldom";

const epubPath = process.argv[2];
if (!epubPath) {
  console.error("用法: node scripts/probe.mjs <path-to.epub>");
  process.exit(1);
}

const zip = await JSZip.loadAsync(await fs.readFile(epubPath));
const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);

console.log(`\n=== 容器 ===`);
console.log(`条目总数: ${names.length}`);
console.log(`第一个条目: ${Object.keys(zip.files)[0]}  ← 必须是 mimetype`);

// --- OPF ---
const containerXml = await zip.file("META-INF/container.xml").async("string");
const opfPath = /full-path\s*=\s*["']([^"']+)["']/i.exec(containerXml)?.[1];
const opfXml = await zip.file(opfPath).async("string");
const version = /<package\b[^>]*\bversion\s*=\s*["']([^"']+)["']/i.exec(opfXml)?.[1];

console.log(`\n=== 包文档 ===`);
console.log(`OPF: ${opfPath}`);
console.log(`EPUB 版本: ${version}`);
console.log(`dc:identifier: ${/<dc:identifier[^>]*>([^<]*)</i.exec(opfXml)?.[1] ?? "(无)"}`);
console.log(`dc:title: ${/<dc:title[^>]*>([^<]*)</i.exec(opfXml)?.[1] ?? "(无)"}`);
console.log(`manifest 条目: ${(opfXml.match(/<item\b/gi) ?? []).length}`);
console.log(`spine 条目: ${(opfXml.match(/<itemref\b/gi) ?? []).length}`);
console.log(`有 nav 文档(EPUB3): ${/properties\s*=\s*["'][^"']*\bnav\b/i.test(opfXml)}`);
console.log(`有 NCX(EPUB2): ${/\.ncx/i.test(opfXml)}`);

// --- 内容文档 ---
const docs = names.filter((n) => /\.x?html?$/i.test(n));
console.log(`\n=== 内容文档 (${docs.length} 个) ===`);

let strictOk = 0;
const problems = [];
let hasEpubNs = 0;
let totalChars = 0;
let maxDoc = { name: "", size: 0 };

for (const name of docs) {
  const xml = await zip.file(name).async("string");
  totalChars += xml.length;
  if (xml.length > maxDoc.size) maxDoc = { name, size: xml.length };

  if (/xmlns:epub\s*=/i.test(xml)) hasEpubNs++;

  // 严格 XML 模式能不能过——这决定我们能否安全地"解析→改DOM→序列化写回"
  const errs = [];
  new DOMParser({
    onError: (lvl, msg) => {
      if (lvl === "error" || lvl === "fatalError") errs.push(msg.split("\n")[0]);
    },
  }).parseFromString(xml, "application/xhtml+xml");

  if (errs.length === 0) strictOk++;
  else problems.push({ name, errs: errs.slice(0, 2) });
}

console.log(`严格 XML 解析通过: ${strictOk}/${docs.length}`);
console.log(`已声明 xmlns:epub: ${hasEpubNs}/${docs.length}  ← 缺的注入批注时要补`);
console.log(`总字节: ${(totalChars / 1024).toFixed(0)} KB`);
console.log(`最大文档: ${maxDoc.name} (${(maxDoc.size / 1024).toFixed(0)} KB)`);

if (problems.length) {
  console.log(`\n⚠ 解析有问题的文档 (${problems.length} 个，只列前 5):`);
  for (const p of problems.slice(0, 5)) {
    console.log(`  ${p.name}`);
    for (const e of p.errs) console.log(`      ${e}`);
  }
}

// --- 抽样看一段真实正文，了解排版套路 ---
const sample = docs.find((n) => !/(cover|title|toc|nav)/i.test(n)) ?? docs[0];
const sampleXml = await zip.file(sample).async("string");
console.log(`\n=== 正文抽样: ${sample} ===`);
console.log(sampleXml.slice(0, 900));

// --- 内联标签统计：切分算法要面对多少嵌套 ---
console.log(`\n=== 内联标签使用情况(全书) ===`);
const tagCount = {};
for (const name of docs) {
  const xml = await zip.file(name).async("string");
  for (const m of xml.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)\b/g)) {
    const t = m[1].toLowerCase();
    tagCount[t] = (tagCount[t] ?? 0) + 1;
  }
}
const inline = ["span", "em", "i", "b", "strong", "code", "a", "sup", "sub", "br", "img", "ruby"];
for (const t of inline) {
  if (tagCount[t]) console.log(`  <${t}>: ${tagCount[t]}`);
}
console.log(`\n块级: ${["p", "div", "h1", "h2", "h3", "li", "td", "pre"].map((t) => `${t}=${tagCount[t] ?? 0}`).join("  ")}`);
