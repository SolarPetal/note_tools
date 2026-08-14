/**
 * 导出链路的共享零件。
 *
 * ## 为什么单独成文件
 *
 * 「导出带标注的 EPUB」和「导出摘录本」是两条不同的路——前者往原书里 upsert，
 * 后者从零建一本新书——但它们必须过**同一道闸**：不能覆盖 `original.epub`、
 * 不能写进 workspace、不接受含 symlink 的目录。
 *
 * ⚠ 这些是安全校验，**绝不能各自复制一份**。两份同名的安全检查迟早漂移，
 * 而漂移的症状是「某一条导出路径悄悄少了一道防线」——没有任何报错会告诉你。
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { flattenToc, hrefPath, parseNav, parseNcx } from "../epub/toc.js";
import { decodeEpubPathRef, resolvePackageHref } from "../epub/paths.js";
import type { ExportTocKind } from "./package.js";

/**
 * 从 TOC（NCX 或 nav）取出每章的显示标题。
 *
 * TOC 里无效的旁支只跳过、不中断——单个坏条目不该让整本书的分组失败；
 * 文档结构本身的校验在各自的 upsert 里独立进行。
 */
export function chapterLabelsFromToc(
  tocXml: string,
  kind: ExportTocKind,
  tocPath: string,
): Map<string, string> {
  const labels = new Map<string, string>();
  const entries = flattenToc(kind === "ncx" ? parseNcx(tocXml) : parseNav(tocXml));
  for (const entry of entries) {
    const rawPath = hrefPath(entry.href);
    if (!rawPath) continue;
    try {
      const decoded = decodeEpubPathRef(rawPath, "export TOC chapter href");
      const chapterPath = resolvePackageHref(tocPath, decoded, "export TOC chapter href");
      if (!labels.has(chapterPath)) labels.set(chapterPath, entry.label);
    } catch {
      // TOC 中无效的旁支不应阻止其他章节按标签分组；主 TOC upsert 仍会独立校验文档结构。
    }
  }
  return labels;
}

/** 导出目标既不能是书库里的原书，也不能落在 workspace 内。 */
export async function assertDestinationAllowed(
  workspaceRoot: string,
  bookDir: string,
  destination: string,
): Promise<void> {
  const [canonicalWorkspace, canonicalOriginal, canonicalDestination] = await Promise.all([
    canonicalizePath(workspaceRoot),
    canonicalizePath(path.join(bookDir, "original.epub")),
    canonicalizePath(destination),
  ]);
  const destinationKey = comparablePath(canonicalDestination);
  const originalKey = comparablePath(canonicalOriginal);
  if (destinationKey === originalKey) {
    throw new Error("拒绝覆盖书库中的 original.epub");
  }

  const workspaceKey = comparablePath(canonicalWorkspace);
  if (
    destinationKey === workspaceKey ||
    destinationKey.startsWith(`${workspaceKey}${path.sep.toLowerCase()}`)
  ) {
    throw new Error("导出目标不能位于 workspace 内");
  }
}

export async function canonicalizePath(file: string): Promise<string> {
  let current = path.resolve(file);
  const missingSegments: string[] = [];
  while (true) {
    try {
      const canonicalParent = await fs.realpath(current);
      return path.join(canonicalParent, ...missingSegments.reverse());
    } catch (error) {
      if (!isMissingFileError(error)) throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

export function comparablePath(file: string): string {
  const resolved = path.resolve(file).normalize("NFC");
  const root = path.parse(resolved).root;
  const withoutTrailing = resolved.length > root.length
    ? resolved.replace(/[\\/]+$/, "")
    : resolved;
  // 即使测试运行在大小写敏感平台，也按 Windows 最保守的规则比较。
  return withoutTrailing.toLocaleLowerCase("en-US");
}

export async function assertWorkspaceDirectory(workspaceRoot: string): Promise<void> {
  const stat = await fs.stat(workspaceRoot);
  if (!stat.isDirectory()) throw new Error(`workspaceRoot 不是目录：${workspaceRoot}`);
}

export async function assertNoFilesystemLinks(root: string, label: string): Promise<void> {
  const walk = async (current: string, relative: string): Promise<void> => {
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) {
      const display = relative || ".";
      throw new Error(
        `${label} 包含符号链接或目录联接（symlink/junction）：${display}`,
      );
    }
    if (!stat.isDirectory()) return;

    const entries = await fs.readdir(current);
    for (const name of entries) {
      const childRelative = relative ? path.join(relative, name) : name;
      await walk(path.join(current, name), childRelative);
    }
  };
  await walk(root, "");
}

export function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function escapeXmlAttribute(value: string): string {
  return escapeXml(value).replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

export function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
