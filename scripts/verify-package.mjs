/**
 * 对 electron-builder 的 Windows directory 产物做无 GUI 冒烟校验。
 *
 * 这里只读取 PE/ASAR 的文件结构，不启动打包后的 Electron 应用，CI 因此不会
 * 弹出窗口或依赖桌面会话。
 */

import { extractFile, listPackage } from "@electron/asar";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(
  await fs.readFile(path.join(projectRoot, "package.json"), "utf8"),
);
const builder = manifest.build ?? {};
const outputDirectory = path.resolve(
  projectRoot,
  builder.directories?.output ?? "dist",
);
const unpackedDirectory = path.join(outputDirectory, "win-unpacked");
const executableName = builder.win?.executableName ?? builder.productName ?? manifest.name;
const executable = path.join(unpackedDirectory, `${executableName}.exe`);
const archive = path.join(unpackedDirectory, "resources", "app.asar");

async function assertNonEmptyFile(file, label) {
  let stat;
  try {
    stat = await fs.stat(file);
  } catch (error) {
    throw new Error(`${label} 不存在：${file}`, { cause: error });
  }
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`${label} 不是非空普通文件：${file}`);
  }
  return stat.size;
}

const executableBytes = await assertNonEmptyFile(executable, "Windows executable");
const archiveBytes = await assertNonEmptyFile(archive, "app.asar");
const archiveEntries = new Map(
  listPackage(archive, { isPack: false }).map((entry) => {
    const extractPath = entry.replace(/^[/\\]+/, "");
    return [extractPath.replaceAll("\\", "/"), extractPath];
  }),
);
const entries = new Set(archiveEntries.keys());

const requiredEntries = [
  "package.json",
  "dist/main.js",
  "dist/preload.cjs",
  "dist/renderer/app.js",
  "dist/renderer/index.html",
  "dist/renderer/styles.css",
  "node_modules/@xmldom/xmldom/package.json",
  "node_modules/jszip/package.json",
  "node_modules/@anthropic-ai/sdk/package.json",
];

for (const entry of requiredEntries) {
  if (!entries.has(entry)) throw new Error(`app.asar 缺少必需文件：${entry}`);
  if (extractFile(archive, archiveEntries.get(entry)).byteLength === 0) {
    throw new Error(`app.asar 中的必需文件为空：${entry}`);
  }
}

const packagedManifest = JSON.parse(
  extractFile(archive, archiveEntries.get("package.json")).toString("utf8"),
);
for (const dependency of ["@xmldom/xmldom", "jszip", "@anthropic-ai/sdk"]) {
  if (!packagedManifest.dependencies?.[dependency]) {
    throw new Error(`打包后的 package.json 缺少生产依赖：${dependency}`);
  }
}

const sourceMaps = [...entries].filter(
  (entry) => entry.startsWith("dist/") && entry.endsWith(".map"),
);
if (sourceMaps.length > 0) {
  throw new Error(`app.asar 不应包含 dist source maps：${sourceMaps.join(", ")}`);
}

const unexpectedTopLevel = [...entries].filter((entry) => {
  const topLevel = entry.split("/", 1)[0];
  return !["dist", "node_modules", "package.json"].includes(topLevel);
});
if (unexpectedTopLevel.length > 0) {
  throw new Error(`app.asar 含未授权的顶层内容：${unexpectedTopLevel.join(", ")}`);
}

console.log("package smoke ok");
console.log(`  executable: ${path.relative(projectRoot, executable)} (${executableBytes} bytes)`);
console.log(`  app.asar:   ${path.relative(projectRoot, archive)} (${archiveBytes} bytes)`);
console.log(`  entries:    ${entries.size}`);
