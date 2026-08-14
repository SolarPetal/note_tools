/**
 * EPUB 包内路径处理。
 *
 * ZIP entry 名与 XML 中的 URI path 是两种不同语义：
 *   - ZIP entry 已经是文件名，绝不能再做 percent-decoding；
 *   - container/OPF 中的路径是 URI path，只允许解码一次。
 *
 * 对外统一返回以 `/` 分隔、相对包根且没有 `.` / `..` 的 canonical path。
 */

import * as path from "node:path";

const CONTROL = /[\u0000-\u001f\u007f]/;
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const ENCODED_SEPARATOR = /%(?:2f|5c)/i;
const WINDOWS_FORBIDDEN = /[<>:"|?*]/;
// Windows 也把 COM¹/²/³、LPT¹/²/³ 视为 DOS 设备名。
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com(?:[1-9]|[¹²³])|lpt(?:[1-9]|[¹²³]))(?:\.|$)/i;

/** 可识别的路径校验错误，调用方不得把它降级成普通的“文件缺失”。 */
export class EpubPathError extends Error {
  readonly code = "ERR_INVALID_EPUB_PATH";

  constructor(message: string) {
    super(message);
    this.name = "EpubPathError";
  }
}

/**
 * 解码 container@full-path / manifest@href 这类 URI path。
 *
 * encoded slash/backslash 明确拒绝：把它们解码成分隔符会造成不同 URI
 * 指向同一磁盘路径，也会让安全校验的口径变得含糊。
 */
export function decodeEpubPathRef(raw: string, context: string): string {
  if (raw === "") fail(context, raw, "路径不能为空");
  if (raw.includes("#") || raw.includes("?")) {
    fail(context, raw, "包内资源路径不得包含 query 或 fragment");
  }
  if (raw.includes("\\")) fail(context, raw, "路径必须使用正斜杠");
  if (ENCODED_SEPARATOR.test(raw)) {
    fail(context, raw, "不得使用 percent-encoded slash/backslash");
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    fail(context, raw, "percent-encoding 非法");
  }

  assertLocalReference(decoded, context, raw);
  return decoded;
}

/**
 * 校验一个已经解码的、相对 EPUB 包根的路径。
 * ZIP entry 应直接传入这里，不能先调用 decodeEpubPathRef。
 */
export function validatePackagePath(packagePath: string, context: string): string {
  assertLocalReference(packagePath, context, packagePath);

  const segments = packagePath.split("/");
  if (segments.some((segment) => segment === "")) {
    fail(context, packagePath, "不得包含空路径段或尾随斜杠");
  }

  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      fail(context, packagePath, "包根路径不得包含 . 或 ..");
    }
    validatePortableSegment(segment, context, packagePath);
  }

  return segments.join("/");
}

/**
 * 将相对于某个包内文件的 href 解析成包根路径。
 * `..` 可以使用，但只能退到包根，不能越过包根。
 */
export function resolvePackageHref(
  baseFile: string,
  decodedHref: string,
  context = "EPUB href",
): string {
  const base = validatePackagePath(baseFile, `${context} base`);
  assertLocalReference(decodedHref, context, decodedHref);
  if (decodedHref === "") fail(context, decodedHref, "路径不能为空");

  const out = base.split("/").slice(0, -1);
  for (const segment of decodedHref.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) fail(context, decodedHref, "路径越过 EPUB 包根");
      out.pop();
      continue;
    }
    validatePortableSegment(segment, context, decodedHref);
    out.push(segment);
  }

  if (out.length === 0) fail(context, decodedHref, "路径不能指向 EPUB 包根目录");
  return validatePackagePath(out.join("/"), context);
}

/** 将 canonical package path 安全换算为工作副本中的本机路径。 */
export function toWorkspacePath(root: string, packagePath: string): string {
  const canonical = validatePackagePath(packagePath, "EPUB package path");
  const base = path.resolve(root);
  const target = path.resolve(base, ...canonical.split("/"));
  const relative = path.relative(base, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail("EPUB package path", packagePath, "路径越过工作副本根目录");
  }
  return target;
}

/**
 * 跨 Windows/macOS 的保守碰撞键。只用于检测，不得拿它替换实际文件名。
 */
export function portablePackagePathKey(packagePath: string): string {
  return validatePackagePath(packagePath, "EPUB package path")
    .normalize("NFC")
    .toLowerCase();
}

function assertLocalReference(value: string, context: string, original: string): void {
  if (value === "") return;
  if (CONTROL.test(value)) fail(context, original, "包含控制字符");
  if (value.includes("\\")) fail(context, original, "路径必须使用正斜杠");
  if (value.startsWith("/") || URI_SCHEME.test(value)) {
    fail(context, original, "只允许 EPUB 包内相对路径");
  }
}

function validatePortableSegment(segment: string, context: string, original: string): void {
  if (CONTROL.test(segment)) fail(context, original, "路径段包含控制字符");
  if (WINDOWS_FORBIDDEN.test(segment)) {
    fail(context, original, "路径段包含 Windows 不支持的字符");
  }
  if (segment.endsWith(".") || segment.endsWith(" ")) {
    fail(context, original, "路径段不得以点或空格结尾");
  }
  if (WINDOWS_DEVICE.test(segment)) {
    fail(context, original, "路径段是 Windows 保留设备名");
  }
}

function fail(context: string, value: string, reason: string): never {
  throw new EpubPathError(`${context} 非法：${reason}（${JSON.stringify(value)}）`);
}
