/**
 * OCF (Open Container Format) 容器读写。
 *
 * EPUB 本质是个 zip，但 OCF 规范有两条硬规矩，违反了阅读器直接拒绝打开：
 *   1. `mimetype` 必须是 zip 中的**第一个**条目
 *   2. `mimetype` 必须以 STORED（不压缩）方式存储，且不带 extra field
 *
 * 这两条是 EPUB 打包最经典的翻车点，本模块把它们写死，不给调用方留出错的余地。
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { Transform, Writable, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DOMParser } from "@xmldom/xmldom";
import JSZip from "jszip";
import {
  decodeEpubPathRef,
  EpubPathError,
  portablePackagePathKey,
  toWorkspacePath,
  validatePackagePath,
} from "./paths.js";

export const MIMETYPE = "application/epub+zip";

/** 容器根描述文件，OCF 规定路径固定 */
const CONTAINER_PATH = "META-INF/container.xml";

export interface UnpackResult {
  /** 工作副本根目录 */
  root: string;
  /** OPF (package document) 相对于 root 的路径，如 `OEBPS/content.opf` */
  opfPath: string;
  /** 解出的全部条目相对路径（POSIX 分隔符） */
  entries: string[];
}

export interface UnpackLimits {
  /** EPUB 压缩包本身的最大字节数。JSZip 需要把它完整读入内存。 */
  maxArchiveBytes: number;
  /** 非目录 entry 的最大数量。 */
  maxFileEntries: number;
  /** 单个 entry 解压后的最大字节数。 */
  maxEntryUncompressedBytes: number;
  /** 全部 entry 解压后的最大总字节数。 */
  maxTotalUncompressedBytes: number;
}

export interface UnpackOptions {
  limits?: Partial<UnpackLimits>;
}

const MiB = 1024 * 1024;

export const DEFAULT_UNPACK_LIMITS: Readonly<UnpackLimits> = Object.freeze({
  maxArchiveBytes: 512 * MiB,
  maxFileEntries: 20_000,
  maxEntryUncompressedBytes: 128 * MiB,
  maxTotalUncompressedBytes: 1024 * MiB,
});

const MAX_CONTAINER_BYTES = MiB;

/**
 * 把 EPUB 解包到目标目录。
 *
 * 注意：原书永远不该被改动，解包出来的工作副本才是给上层折腾的。
 * 调用方负责保证 `destDir` 是专用目录——本函数不会去清理已有内容。
 */
export async function unpackEpub(
  epubPath: string,
  destDir: string,
  opts: UnpackOptions = {},
): Promise<UnpackResult> {
  const limits = resolveLimits(opts.limits);
  const stat = await fs.stat(epubPath);
  if (!stat.isFile()) throw new Error(`EPUB 路径不是普通文件：${epubPath}`);
  if (stat.size > limits.maxArchiveBytes) {
    throw limitError("压缩包", stat.size, limits.maxArchiveBytes);
  }

  const buf = await fs.readFile(epubPath);
  if (buf.byteLength > limits.maxArchiveBytes) {
    throw limitError("压缩包", buf.byteLength, limits.maxArchiveBytes);
  }

  const header = checkOcfHeader(buf);
  if (!header.ok) {
    throw new Error(`不是合法的 EPUB：OCF 头部不符合规范\n${header.problems.join("\n")}`);
  }

  const zip = await JSZip.loadAsync(buf);
  const files = validateZipEntries(zip, limits);
  const byPath = new Map(files.map((file) => [file.packagePath, file.entry]));

  const mimeEntry = byPath.get("mimetype");
  if (!mimeEntry) {
    throw new Error(`不是合法的 EPUB：缺少 mimetype 条目 (${epubPath})`);
  }
  const mime = (await readEntryLimited(
    mimeEntry,
    Math.min(1024, limits.maxEntryUncompressedBytes),
    "mimetype",
  )).toString("utf8");
  if (mime !== MIMETYPE) {
    throw new Error(`mimetype 内容异常，期望 "${MIMETYPE}"，实际 "${mime}"`);
  }

  const containerEntry = byPath.get(CONTAINER_PATH);
  if (!containerEntry) {
    throw new Error(`不是合法的 EPUB：缺少 ${CONTAINER_PATH}`);
  }
  const containerXml = (
    await readEntryLimited(
      containerEntry,
      Math.min(MAX_CONTAINER_BYTES, limits.maxEntryUncompressedBytes),
      CONTAINER_PATH,
    )
  ).toString("utf8");
  const opfPath = parseContainerOpfPath(containerXml);
  if (!byPath.has(opfPath)) {
    throw new Error(`${CONTAINER_PATH} 指向不存在的 OPF：${opfPath}`);
  }

  const entries: string[] = [];
  const budget = { total: 0 };
  const createdFiles: string[] = [];
  try {
    for (const file of files) {
      const outPath = toWorkspacePath(destDir, file.packagePath);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await streamEntryToFile(file.entry, outPath, limits, budget, file.packagePath);
      createdFiles.push(outPath);
      entries.push(file.packagePath);
    }
  } catch (err) {
    // 只回滚本次成功创建的文件；调用方预先存在的文件一律不碰。
    for (const file of createdFiles.reverse()) {
      await fs.rm(file, { force: true }).catch(() => {});
    }
    throw err;
  }

  return { root: destDir, opfPath, entries };
}

/**
 * 把工作副本重新打包成 EPUB。
 *
 * `entryOrder` 用于保持条目顺序稳定——不是规范要求，但让两次导出的产物可 diff，
 * 排查「这次导出和上次差在哪」时会省很多事。
 */
export async function packEpub(
  srcDir: string,
  destEpubPath: string,
  opts: { entryOrder?: string[] } = {},
): Promise<void> {
  const zip = new JSZip();

  // ① mimetype 必须第一个写入且不压缩——顺序由写入顺序决定
  zip.file("mimetype", MIMETYPE, { compression: "STORE" });

  const all = await listFilesRecursive(srcDir);
  const rest = all.filter((p) => p !== "mimetype");

  // 按给定顺序排，未在顺序表中的追加到末尾（保证新增文件不会被丢掉）
  const ordered = opts.entryOrder ? stableOrder(rest, opts.entryOrder) : rest.sort();

  for (const rel of ordered) {
    const data = await fs.readFile(toWorkspacePath(srcDir, rel));
    zip.file(rel, data, { compression: "DEFLATE" });
  }

  const out = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 9 },
  });
  const header = checkOcfHeader(out);
  if (!header.ok) {
    throw new Error(`内部错误：打包产物不符合 OCF 规范\n${header.problems.join("\n")}`);
  }
  await atomicWriteFile(destEpubPath, out);
}

/** 从 META-INF/container.xml 中读出并校验 OPF package path。 */
export function parseContainerOpfPath(xml: string): string {
  const doc = new DOMParser().parseFromString(xml, "application/xml") as unknown as Document;
  const byNs = Array.from(doc.getElementsByTagNameNS("*", "rootfile")) as unknown as Element[];
  const rootfiles =
    byNs.length > 0
      ? byNs
      : (Array.from(doc.getElementsByTagName("rootfile")) as unknown as Element[]);
  const rootfile =
    rootfiles.find(
      (el) => el.getAttribute("media-type") === "application/oebps-package+xml",
    ) ?? rootfiles[0];
  const raw = rootfile?.getAttribute("full-path");
  if (!raw) throw new Error(`${CONTAINER_PATH} 中找不到 rootfile@full-path`);
  return validatePackagePath(
    decodeEpubPathRef(raw, `${CONTAINER_PATH} rootfile@full-path`),
    `${CONTAINER_PATH} rootfile@full-path`,
  );
}

/** 从已解包的工作副本自身重新定位 OPF，复用旧 workspace 时不能相信新文件的布局。 */
export async function locateWorkspaceOpf(root: string): Promise<string> {
  const container = toWorkspacePath(root, CONTAINER_PATH);
  const opfPath = parseContainerOpfPath(await fs.readFile(container, "utf8"));
  const stat = await fs.stat(toWorkspacePath(root, opfPath));
  if (!stat.isFile()) throw new Error(`${CONTAINER_PATH} 指向的 OPF 不是普通文件：${opfPath}`);
  return opfPath;
}

async function listFilesRecursive(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  const items = await fs.readdir(dir, { withFileTypes: true });
  for (const item of items) {
    const rel = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isSymbolicLink()) {
      throw new Error(`拒绝打包符号链接：${rel}`);
    } else if (item.isDirectory()) {
      out.push(...(await listFilesRecursive(path.join(dir, item.name), rel)));
    } else if (item.isFile()) {
      out.push(validatePackagePath(rel, "workspace entry"));
    } else {
      throw new Error(`拒绝打包非常规文件：${rel}`);
    }
  }
  return out;
}

/** 已知条目按 order 排，未知条目按字典序追加在后 */
function stableOrder(items: string[], order: string[]): string[] {
  const rank = new Map(order.map((name, i) => [name, i]));
  const known = items.filter((p) => rank.has(p)).sort((a, b) => rank.get(a)! - rank.get(b)!);
  const unknown = items.filter((p) => !rank.has(p)).sort();
  return [...known, ...unknown];
}

interface ValidatedZipEntry {
  packagePath: string;
  entry: JSZip.JSZipObject;
}

interface SizedZipObject extends JSZip.JSZipObject {
  _data?: { uncompressedSize?: unknown };
}

function validateZipEntries(zip: JSZip, limits: UnpackLimits): ValidatedZipEntry[] {
  const files: ValidatedZipEntry[] = [];
  const seen = new Map<string, string>();
  let declaredTotal = 0;

  const allEntries = Object.values(zip.files);
  if (allEntries.length > limits.maxFileEntries) {
    throw limitError("ZIP entry 数量", allEntries.length, limits.maxFileEntries);
  }

  for (const entry of allEntries) {
    if (entry.dir) continue;
    const raw = entry.unsafeOriginalName ?? entry.name;
    const packagePath = validatePackagePath(raw, `ZIP entry ${JSON.stringify(raw)}`);
    if (entry.name !== packagePath) {
      throw new EpubPathError(
        `ZIP entry 被解压库规范化，拒绝使用：${JSON.stringify(raw)} → ${JSON.stringify(entry.name)}`,
      );
    }

    const collisionKey = portablePackagePathKey(packagePath);
    const prior = seen.get(collisionKey);
    if (prior) {
      throw new EpubPathError(
        `ZIP entry 在常见文件系统上发生路径碰撞：${JSON.stringify(prior)} / ${JSON.stringify(packagePath)}`,
      );
    }
    seen.set(collisionKey, packagePath);

    const declared = declaredUncompressedSize(entry);
    if (declared !== null) {
      if (declared > limits.maxEntryUncompressedBytes) {
        throw limitError(`entry ${packagePath}`, declared, limits.maxEntryUncompressedBytes);
      }
      declaredTotal += declared;
      if (!Number.isSafeInteger(declaredTotal)) {
        throw new Error("ZIP 声明的解压后总大小超出安全整数范围");
      }
      if (declaredTotal > limits.maxTotalUncompressedBytes) {
        throw limitError("解压后总大小", declaredTotal, limits.maxTotalUncompressedBytes);
      }
    }

    files.push({ packagePath, entry });
  }

  // `A` 与 `a/b` 在大小写不敏感文件系统上会形成“文件作为目录”的冲突。
  for (const [key, original] of seen) {
    const parts = key.split("/");
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      const fileAtPrefix = seen.get(prefix);
      if (fileAtPrefix) {
        throw new EpubPathError(
          `ZIP entry 路径层级冲突：${JSON.stringify(fileAtPrefix)} / ${JSON.stringify(original)}`,
        );
      }
    }
  }

  return files;
}

function declaredUncompressedSize(entry: JSZip.JSZipObject): number | null {
  const value = (entry as SizedZipObject)._data?.uncompressedSize;
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`ZIP entry ${JSON.stringify(entry.name)} 的大小元数据非法`);
  }
  return value;
}

async function readEntryLimited(
  entry: JSZip.JSZipObject,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  const collector = new Writable({
    write(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const nextTotal = total + data.byteLength;
      if (nextTotal > maxBytes) {
        callback(limitError(label, nextTotal, maxBytes));
        return;
      }
      total = nextTotal;
      chunks.push(data);
      callback();
    },
  });
  await pipeline(entry.nodeStream("nodebuffer"), collector);
  return Buffer.concat(chunks, total);
}

async function streamEntryToFile(
  entry: JSZip.JSZipObject,
  outPath: string,
  limits: UnpackLimits,
  budget: { total: number },
  label: string,
): Promise<void> {
  let entryBytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
      const bytes = chunk.byteLength;
      const nextEntry = entryBytes + bytes;
      const nextTotal = budget.total + bytes;
      if (nextEntry > limits.maxEntryUncompressedBytes) {
        callback(limitError(`entry ${label}`, nextEntry, limits.maxEntryUncompressedBytes));
        return;
      }
      if (nextTotal > limits.maxTotalUncompressedBytes) {
        callback(limitError("解压后总大小", nextTotal, limits.maxTotalUncompressedBytes));
        return;
      }
      entryBytes = nextEntry;
      budget.total = nextTotal;
      callback(null, chunk);
    },
  });

  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    // 先取得独占 FileHandle。若目标已存在，handle 仍为 null，清理逻辑绝不能碰它。
    handle = await fs.open(outPath, "wx");
    const writer = new Writable({
      write(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        void handle!.write(data).then(() => callback(), callback);
      },
      final(callback: TransformCallback): void {
        void handle!.sync().then(() => callback(), callback);
      },
    });
    await pipeline(
      entry.nodeStream("nodebuffer"),
      limiter,
      writer,
    );
    await handle.close();
    handle = null;
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
      await fs.rm(outPath, { force: true }).catch(() => {});
    }
    throw err;
  }
}

function resolveLimits(overrides: Partial<UnpackLimits> | undefined): UnpackLimits {
  const limits: UnpackLimits = { ...DEFAULT_UNPACK_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`unpack limit ${name} 必须是正安全整数`);
    }
  }
  return limits;
}

function limitError(label: string, actual: number, limit: number): Error {
  return new Error(`${label}超出安全限额：${actual} > ${limit}`);
}

async function atomicWriteFile(file: string, data: Buffer): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const temp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(temp, "wx");
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(temp, file);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 字节级 OCF 头部校验
// ---------------------------------------------------------------------------

export interface OcfHeaderCheck {
  ok: boolean;
  problems: string[];
}

/**
 * 直接读 zip 的第一个 local file header，逐字节验证 OCF 对 `mimetype` 的三条硬规矩。
 *
 * 为什么要读字节而不是用 zip 库：库会把「顺序」和「压缩方式」这些信息抹平，
 * 而阅读器判断一个文件是不是 EPUB，读的**正是这几个字节**。
 * epubcheck 的 OCF 检查也是这么做的。
 *
 * local file header 结构（PKZIP APPNOTE 4.3.7）：
 * ```
 *   0  4  签名 "PK\x03\x04"
 *   8  2  压缩方法  0=STORED  8=DEFLATE
 *  26  2  文件名长度
 *  28  2  extra field 长度
 *  30  n  文件名
 * ```
 */
export function checkOcfHeader(buf: Buffer): OcfHeaderCheck {
  const problems: string[] = [];

  if (buf.length < 30) {
    return { ok: false, problems: ["文件太小，不可能是合法的 zip"] };
  }
  if (buf.readUInt32LE(0) !== 0x04034b50) {
    problems.push("开头不是 local file header 签名 PK\\x03\\x04");
    return { ok: false, problems };
  }

  const flags = buf.readUInt16LE(6);
  const method = buf.readUInt16LE(8);
  const compressedSize = buf.readUInt32LE(18);
  const uncompressedSize = buf.readUInt32LE(22);
  const nameLen = buf.readUInt16LE(26);
  const extraLen = buf.readUInt16LE(28);
  const contentStart = 30 + nameLen + extraLen;
  if (contentStart > buf.length) {
    return { ok: false, problems: ["mimetype local header 的文件名或 extra field 越过文件边界"] };
  }
  const name = buf.subarray(30, 30 + nameLen).toString("latin1");

  if (name !== "mimetype") {
    problems.push(`zip 的第一个条目必须是 "mimetype"，实际是 "${name}"`);
  }
  if (method !== 0) {
    problems.push(`mimetype 必须以 STORED(0) 存储，实际压缩方法为 ${method}`);
  }
  if (extraLen !== 0) {
    problems.push(`mimetype 不得带 extra field，实际长度 ${extraLen}`);
  }

  if ((flags & 0x0001) !== 0) problems.push("mimetype 不得加密");
  if ((flags & 0x0008) !== 0) problems.push("mimetype 不得使用 data descriptor");
  if (method === 0 && compressedSize !== MIMETYPE.length) {
    problems.push(`mimetype 压缩后大小应为 ${MIMETYPE.length}，实际 ${compressedSize}`);
  }
  if (uncompressedSize !== MIMETYPE.length) {
    problems.push(`mimetype 解压后大小应为 ${MIMETYPE.length}，实际 ${uncompressedSize}`);
  }
  if (contentStart + compressedSize > buf.length) {
    problems.push("mimetype 声明内容越过文件边界");
  }

  // 内容紧跟在文件名之后（STORED 时未压缩，可直接读）
  if (
    method === 0 &&
    name === "mimetype" &&
    compressedSize === MIMETYPE.length &&
    contentStart + compressedSize <= buf.length
  ) {
    const content = buf.subarray(contentStart, contentStart + compressedSize).toString("latin1");
    if (content !== MIMETYPE) {
      problems.push(`mimetype 内容应为 "${MIMETYPE}"，实际 "${content}"`);
    }
  }

  return { ok: problems.length === 0, problems };
}
