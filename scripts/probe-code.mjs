/**
 * 代码块与排版诊断。
 *
 * 动手改样式之前先看清楚要面对什么：
 *   - <pre> 里的原始文本是什么形态（有没有缩进？行多长？）
 *   - 书自带的 CSS 有没有固定宽度、white-space 之类会撑出横向滚动条的东西
 *   - 有没有超宽的图片 / 表格
 *
 * 用法: node scripts/probe-code.mjs "<path-to.epub>"
 */

import { promises as fs } from "node:fs";
import JSZip from "jszip";

const epubPath = process.argv[2];
if (!epubPath) {
  console.error("用法: node scripts/probe-code.mjs <path-to.epub>");
  process.exit(1);
}

const zip = await JSZip.loadAsync(await fs.readFile(epubPath));
const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);

// --- 书自带的 CSS ---
console.log("=== 书自带 CSS 里跟宽度/换行相关的规则 ===");
for (const name of names.filter((n) => /\.css$/i.test(n))) {
  const css = await zip.file(name).async("string");
  console.log(`\n--- ${name} (${css.length} 字节) ---`);
  const risky = css.match(
    /[^{}]*\{[^}]*(width\s*:|white-space\s*:|overflow|min-width|position\s*:\s*absolute|float)[^}]*\}/gi,
  );
  if (!risky) {
    console.log("  (没有宽度/换行相关规则)");
  } else {
    for (const r of risky.slice(0, 14)) console.log("  " + r.replace(/\s+/g, " ").trim());
    if (risky.length > 14) console.log(`  … 还有 ${risky.length - 14} 条`);
  }
  const preRule = css.match(/[^{}]*\bpre\b[^{}]*\{[^}]*\}/gi);
  if (preRule) {
    console.log("  ▸ pre 相关:");
    for (const r of preRule.slice(0, 6)) console.log("    " + r.replace(/\s+/g, " ").trim());
  }
}

// --- 代码块统计 ---
const docs = names.filter((n) => /\.x?html?$/i.test(n));
let total = 0;
let maxLine = { len: 0, text: "", file: "" };
const lineLens = [];
const samples = [];
let leadingSpaceBlocks = 0;
let nbspBlocks = 0;

for (const name of docs) {
  const xhtml = await zip.file(name).async("string");
  for (const m of xhtml.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi)) {
    total++;
    const raw = m[1];
    // 还原成纯文本
    const text = raw
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'");

    if (/&nbsp;|\u00a0/.test(raw)) nbspBlocks++;
    const lines = text.split("\n");
    if (lines.some((l) => /^[ \t\u00a0]{2,}/.test(l))) leadingSpaceBlocks++;

    for (const l of lines) {
      lineLens.push(l.length);
      if (l.length > maxLine.len) maxLine = { len: l.length, text: l, file: name };
    }
    if (samples.length < 4 && lines.length > 5) samples.push({ name, raw, text });
  }
}

lineLens.sort((a, b) => a - b);
const pct = (p) => lineLens[Math.floor(lineLens.length * p)] ?? 0;

console.log(`\n=== 代码块统计 ===`);
console.log(`<pre> 总数: ${total}`);
console.log(`总行数: ${lineLens.length}`);
console.log(`行长分位: p50=${pct(0.5)}  p90=${pct(0.9)}  p99=${pct(0.99)}  max=${maxLine.len}`);
console.log(`最长行出现在 ${maxLine.file}:`);
console.log(`  "${maxLine.text.slice(0, 120)}${maxLine.text.length > 120 ? "…" : ""}"`);
console.log(`含前导缩进的块: ${leadingSpaceBlocks}/${total}  ← 少说明缩进已被转换流程吃掉`);
console.log(`含 &nbsp; 的块: ${nbspBlocks}/${total}  ← 多说明缩进是用不换行空格伪造的`);

console.log(`\n=== 代码块原样抽样 ===`);
for (const s of samples.slice(0, 3)) {
  console.log(`\n--- ${s.name} ---`);
  console.log("【HTML 原文】");
  console.log(s.raw.slice(0, 420).replace(/\n/g, "\\n\n"));
  console.log("【还原文本】");
  console.log(s.text.split("\n").slice(0, 14).map((l) => `  |${l}`).join("\n"));
}

// --- 图片宽度 ---
console.log(`\n=== 图片 ===`);
let imgWithWidth = 0, imgTotal = 0;
for (const name of docs) {
  const xhtml = await zip.file(name).async("string");
  for (const m of xhtml.matchAll(/<img\b[^>]*>/gi)) {
    imgTotal++;
    if (/\bwidth\s*=|\bstyle\s*=\s*"[^"]*width/i.test(m[0])) imgWithWidth++;
  }
}
console.log(`<img> 共 ${imgTotal}，其中 ${imgWithWidth} 个带显式宽度  ← 带死宽度的可能撑破容器`);
