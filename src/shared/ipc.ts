/**
 * IPC 信任边界里的纯函数。
 *
 * 这里故意不依赖 Electron：URL 判定和 runtime validation 可以直接用 Vitest
 * 覆盖，主进程只负责把 Electron event 翻译成这些函数需要的普通数据。
 *
 * 唯一的 import 是 `core/epub/marks` 的颜色词汇表——它同样是零依赖的纯常量。
 * 校验颜色必须用**那一份**闭集，在这里另抄一份色名列表迟早与 marks 漂移，
 * 而漂移的症状是「某个颜色在渲染进程能选、过不了 IPC 校验」。
 */

import { isHlColor } from "../core/epub/marks.js";
import { DEFAULT_AI_AUTH_STYLE, isAiAuthStyle, type AiAuthStyle } from "../core/ai/types.js";

export const APP_DOCUMENT_URL = "nt://local/app/index.html";

export const BOOK_DOCUMENT_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "media-src 'self' data:",
  "connect-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "manifest-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
  "sandbox allow-same-origin allow-popups",
].join("; ");

const BOOK_ID = /^[0-9a-f]{16}$/;

/**
 * 输入校验失败。**这个错误的文案可以安全地展示给用户。**
 *
 * ## 为什么需要一个专门的类型
 *
 * `handleTrustedIpc` 会把所有异常替换成通道级的固定文案，理由是正当的：
 * Node/fs 的原始错误常常带着绝对路径，直接外抛等于把书库结构泄给渲染进程。
 *
 * 但**输入校验错误不属于那一类**——它描述的是渲染进程自己刚递过来的参数，
 * 不含任何路径、凭据或书库信息，而且恰恰是用户修正输入所必需的。一律遮蔽的
 * 代价是真实的：AI 设置里无论填错哪个字段，用户看到的都是同一句「保存 AI
 * 设置失败，请检查填写内容」——查不出是 URL 漏了 `https://`、还是模型名留空了。
 *
 * ## 为什么继承 TypeError
 *
 * 校验失败在语义上本就是类型/格式错误；继承之后既拿到可辨识的标记，
 * 现有那些 `expect(...).toThrow(TypeError)` 断言也一条都不用改。
 */
export class InputError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

const BIDI_CONTROL = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/** 56 个最坏 4-byte code point + suffix 仍低于常见的 255-byte 文件名上限。 */
const MAX_EXPORT_TITLE_CODE_POINTS = 56;

// ---------------------------------------------------------------------------
// IPC wire contracts —— Main / preload / renderer 只能引用这一份
// ---------------------------------------------------------------------------

export interface ChapterInfo {
  href: string;
  path: string;
  label: string;
  index: number;
}

export interface BookWire {
  id: string;
  title: string;
  creator: string;
  epubVersion: string;
  reused: boolean;
  chapters: ChapterInfo[];
  /** 打开时索引重建产生的告警（某章解析失败等）。从前被主进程丢弃，用户毫不知情 */
  warnings: string[];
}

/**
 * 书架条目的 wire 契约。
 *
 * 这个文件刻意零依赖（见文件头），所以它与 `core/library/library.ts` 的 `ShelfItem`
 * 是两份独立声明——`ChapterInfo` 早就是这样了，是有意的边界设计。
 * 但两份声明会各自漂移，因此 `main/index.ts` 里有一条编译期断言把它们焊在一起。
 *
 * 只含 bookId 与业务字段，**绝不含绝对路径**。
 */
export interface ShelfItemWire {
  id: string;
  title: string;
  creator: string;
  epubVersion: string;
  contentHash: string;
  spineCount: number;
  textLength: number;
  annotationCount: number;
  chapterIndex: number;
  scrollRatio: number;
  lastReadAt: string | null;
}

export interface TextQuoteSelectorWire {
  type: "TextQuoteSelector";
  exact: string;
  prefix?: string;
  suffix?: string;
}

export interface TextPositionSelectorWire {
  type: "TextPositionSelector";
  start: number;
  end: number;
}

export type AnnotationSelectorWire = TextQuoteSelectorWire | TextPositionSelectorWire;

export interface AnnotationWire {
  id: string;
  anchorId: string;
  chapter: string;
  target: {
    source: string;
    selector: AnnotationSelectorWire[];
  };
  body?: {
    type: "TextualBody";
    value: string;
    format: "text/plain";
  };
  /** 高亮颜色。⚠ 来自持久化的 index.json，渲染进程拼进 class 前必须用 `isHlColor` 校验 */
  color?: string;
  created: string;
  modified?: string;
}

export interface ChapterSaveResult {
  count: number;
  annotations: AnnotationWire[];
  warnings: string[];
}

export interface ExportAnnotatedEpubResultWire {
  annotationCount: number;
  warnings: string[];
}

/** 摘录本导出结果。比带标注导出多一个「几章」，因为摘录本是按章分页的 */
export interface ExportExcerptResultWire {
  annotationCount: number;
  chapterCount: number;
  warnings: string[];
}

/** 检索命中。`annotation` 原样带出，渲染侧直接喂给 jumpTo */
export interface AnnotationHitWire {
  bookId: string;
  bookTitle: string;
  bookCreator: string;
  annotation: AnnotationWire;
  field: "quote" | "note";
}

export interface SearchAnnotationsArgs {
  query: string;
  /** 空数组 = 不按颜色筛 */
  colors: string[];
}

export interface SearchAnnotationsResultWire {
  hits: AnnotationHitWire[];
  /** 真实命中总数，可能大于 hits.length */
  total: number;
  /** ⚠ 被截断时必须为 true，UI 要如实显示「显示前 N 条，共 M 条」 */
  truncated: boolean;
}

export interface NtApi {
  pickAndOpenBook(): Promise<BookWire | null>;
  openBookById(bookId: string): Promise<BookWire>;
  listShelf(): Promise<ShelfItemWire[]>;
  /**
   * 从书库里彻底删除一本书（含 workspace 里的全部标注）。
   *
   * 返回 `false` 表示这本书本来就不在了——不是错误，调用方据此决定要不要提示。
   */
  deleteBook(bookId: string): Promise<boolean>;
  /** 跨书检索标注（引文与批注）。返回上限由主进程决定，不接受渲染进程指定 */
  searchAnnotations(args: SearchAnnotationsArgs): Promise<SearchAnnotationsResultWire>;
  exportBook(bookId: string): Promise<ExportAnnotatedEpubResultWire | null>;
  /** 导出摘录本（只有重点，按章分页）。`null` = 用户取消了 Save Dialog */
  exportExcerpt(bookId: string): Promise<ExportExcerptResultWire | null>;
  saveChapter(bookId: string, chapterPath: string, xhtml: string): Promise<ChapterSaveResult>;
  listAnnotations(bookId: string): Promise<AnnotationWire[]>;
  loadState(bookId: string): Promise<ReadingStateWire | null>;
  saveState(bookId: string, chapterIndex: number, scrollRatio: number): Promise<void>;
  snapshotState(bookId: string, chapterIndex: number, scrollRatio: number): void;
  openExternal(url: string): Promise<void>;
  aiGetSettings(): Promise<AiSettingsViewWire>;
  aiSaveSettings(args: AiSettingsSaveArgs): Promise<AiSettingsViewWire>;
  aiClearSettings(): Promise<AiSettingsViewWire>;
  aiAsk(args: AiAskArgs): Promise<void>;
  aiCancel(): void;
  /** 订阅流式回答。返回取消订阅函数 */
  onAiChunk(handler: (requestId: string, chunk: AiChunkWire) => void): () => void;
  /** macOS 菜单里的「AI 设置…」。返回取消订阅函数 */
  onOpenSettings(handler: () => void): () => void;
}

export interface ChapterSaveArgs {
  bookId: string;
  chapterPath: string;
  xhtml: string;
}

export interface StateSaveArgs {
  bookId: string;
  chapterIndex: number;
  scrollRatio: number;
}

/** AI 设置递给渲染进程的形态。**刻意不含 apiKey** */
export interface AiSettingsViewWire {
  configured: boolean;
  protocol: "anthropic" | "openai";
  /** 完整 baseUrl（已剥 userinfo），供设置页无损回填 */
  baseUrl: string;
  /** 只有 host，没有 scheme / path / userinfo。给提示文案用 */
  baseUrlHost: string;
  model: string;
  /** key 放哪个头：`x-api-key`（官方）/ `bearer`（多数中转站）。仅 Anthropic 用 */
  authStyle: string;
  /** 密钥是否真被操作系统加密。Linux 缺 keyring 时会是 false */
  keyEncrypted: boolean;
}

export interface AiSettingsSaveArgs {
  protocol: "anthropic" | "openai";
  baseUrl: string;
  apiKey: string;
  model: string;
  /** `x-api-key` 或 `bearer`。仅 Anthropic 协议使用 */
  authStyle: AiAuthStyle;
}

export interface AiAskArgs {
  requestId: string;
  bookId: string;
  chapterPath: string;
  quote: string;
  question: string;
}

/** 主进程逐块推给渲染进程的回答 */
export type AiChunkWire =
  | { type: "text"; text: string }
  | { type: "done" }
  | { type: "error"; message: string };

export interface ReadingStateWire {
  chapterIndex: number;
  scrollRatio: number;
}

export interface BookResourceLocation {
  bookId: string;
  resourcePath: string;
}

export function isBookId(value: unknown): value is string {
  return typeof value === "string" && BOOK_ID.test(value);
}

export function readBookId(value: unknown): string {
  if (!isBookId(value)) throw new InputError("bookId 无效");
  return value;
}

// ---------------------------------------------------------------------------
// 检索参数的 runtime validation
// ---------------------------------------------------------------------------

const MAX_QUERY_CHARS = 200;
const MAX_COLOR_FILTERS = 16;

/**
 * 检索参数校验。
 *
 * ⚠ `limit` **刻意不在这里**——它由主进程硬定。让渲染进程指定返回条数，等于
 * 允许它要求「返回十万条」，那是一条免费的内存放大通道。
 *
 * 查询串本身不需要转义：检索走 `String.includes`，从不编译正则，所以
 * `.*` / `(` / `[a-z]` 都只是普通字符。这里只管长度与类型。
 */
export function readSearchAnnotationsArgs(value: unknown): SearchAnnotationsArgs {
  const record = readRecord(value);

  const query = record.query;
  if (typeof query !== "string" || query.length > MAX_QUERY_CHARS) {
    throw new InputError("检索词无效");
  }

  const rawColors = record.colors;
  if (rawColors !== undefined && !Array.isArray(rawColors)) {
    throw new InputError("颜色筛选无效");
  }
  const colors = Array.isArray(rawColors) ? rawColors : [];
  if (colors.length > MAX_COLOR_FILTERS) throw new InputError("颜色筛选无效");
  for (const color of colors) {
    // 颜色会被拿去比对，也可能进 class——不可信输入必须逐个校验
    if (!isHlColor(color)) throw new InputError("颜色筛选无效");
  }

  return { query, colors: colors as string[] };
}

/** 生成跨平台安全、长度受控的导出文件名；绝对路径始终只由 Main 决定。 */
export function safeExportFileName(title: string, suffix = "-annotated.epub"): string {
  const cleaned = title
    .normalize("NFC")
    .replace(BIDI_CONTROL, "")
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  const limited = Array.from(cleaned)
    .slice(0, MAX_EXPORT_TITLE_CODE_POINTS)
    .join("")
    .trim()
    .replace(/[. ]+$/g, "");
  return `${limited || "book"}${suffix}`;
}

export function expectNoArguments(args: readonly unknown[]): void {
  if (args.length !== 0) throw new InputError("参数数量无效");
}

export function expectOneArgument(args: readonly unknown[]): unknown {
  if (args.length !== 1) throw new InputError("参数数量无效");
  return args[0];
}

export function readChapterSaveArgs(value: unknown): ChapterSaveArgs {
  const record = readRecord(value);
  const bookId = readBookId(record.bookId);
  const chapterPath = record.chapterPath;
  const xhtml = record.xhtml;

  if (
    typeof chapterPath !== "string" ||
    chapterPath.length === 0 ||
    chapterPath.length > 4096 ||
    chapterPath.includes("\0")
  ) {
    throw new InputError("chapterPath 无效");
  }
  if (typeof xhtml !== "string" || xhtml.length === 0) {
    throw new InputError("xhtml 无效");
  }
  return { bookId, chapterPath, xhtml };
}

export function readStateSaveArgs(value: unknown): StateSaveArgs {
  const record = readRecord(value);
  const bookId = readBookId(record.bookId);
  const chapterIndex = record.chapterIndex;
  const scrollRatio = record.scrollRatio;

  if (!Number.isSafeInteger(chapterIndex) || (chapterIndex as number) < 0) {
    throw new InputError("chapterIndex 无效");
  }
  if (
    typeof scrollRatio !== "number" ||
    !Number.isFinite(scrollRatio) ||
    scrollRatio < 0 ||
    scrollRatio > 1
  ) {
    throw new InputError("scrollRatio 无效");
  }
  return { bookId, chapterIndex: chapterIndex as number, scrollRatio };
}

/** 从不可信的 reading-state.json 中只挑出 renderer 真正需要的字段。 */
export function readReadingState(value: unknown, chapterCount: number): ReadingStateWire | null {
  if (!Number.isSafeInteger(chapterCount) || chapterCount < 0) return null;

  const record = asRecord(value);
  if (!record) return null;
  const chapterIndex = record.chapterIndex;
  const scrollRatio = record.scrollRatio;
  const updatedAt = record.updatedAt;

  if (
    !Number.isSafeInteger(chapterIndex) ||
    (chapterIndex as number) < 0 ||
    (chapterIndex as number) >= chapterCount
  ) {
    return null;
  }
  if (
    typeof scrollRatio !== "number" ||
    !Number.isFinite(scrollRatio) ||
    scrollRatio < 0 ||
    scrollRatio > 1
  ) {
    return null;
  }
  if (typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt))) return null;

  return { chapterIndex: chapterIndex as number, scrollRatio };
}

export function isTrustedAppUrl(value: string): boolean {
  const url = parseUrl(value);
  return Boolean(
    url &&
      url.protocol === "nt:" &&
      url.hostname === "local" &&
      url.port === "" &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "/app/index.html" &&
      url.search === "",
  );
}

export function isAllowedExternalUrl(value: string): boolean {
  const url = parseUrl(value);
  return Boolean(
    url &&
      url.protocol === "https:" &&
      url.hostname !== "" &&
      url.username === "" &&
      url.password === "",
  );
}

export function readAllowedExternalUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 8192 || !isAllowedExternalUrl(value)) {
    throw new InputError("外部 URL 无效");
  }
  return new URL(value).href;
}

export function isTrustedIpcContext(context: {
  senderUrl: string;
  frameUrl: string;
  isMainFrame: boolean;
}): boolean {
  return (
    context.isMainFrame &&
    isTrustedAppUrl(context.senderUrl) &&
    isTrustedAppUrl(context.frameUrl)
  );
}

/** 解析书页 URL；query 不参与 EPUB 章节寻址，存在时直接拒绝。 */
export function parseBookResourceUrl(value: string): BookResourceLocation | null {
  const url = parseUrl(value);
  if (
    !url ||
    url.protocol !== "nt:" ||
    url.hostname !== "local" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== ""
  ) {
    return null;
  }

  const raw = url.pathname.split("/");
  if (raw.length < 4 || raw[0] !== "" || raw[1] !== "book") return null;

  const decoded = raw.slice(2).map(decodeSegment);
  if (decoded.some((segment) => segment === null)) return null;
  const [bookId, ...pathSegments] = decoded as string[];
  if (!isBookId(bookId) || pathSegments.length === 0) return null;

  const resourcePath = normalizePackagePath(pathSegments.join("/"));
  return resourcePath ? { bookId, resourcePath } : null;
}

/** 规范化 EPUB 包内相对路径，并拒绝逃出包根目录的输入。 */
export function normalizePackagePath(value: string): string | null {
  if (value === "" || value.startsWith("/") || value.includes("\\") || value.includes("\0")) {
    return null;
  }

  const out: string[] = [];
  for (const segment of value.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out.length > 0 ? out.join("/") : null;
}

function readRecord(value: unknown): Record<string, unknown> {
  const record = asRecord(value);
  if (!record) throw new InputError("参数必须是对象");
  return record;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function decodeSegment(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value);
    return decoded === "" || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")
      ? null
      : decoded;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// AI 设置与提问的 runtime validation
// ---------------------------------------------------------------------------

const MAX_BASE_URL_CHARS = 2048;
const MAX_API_KEY_CHARS = 512;
const MAX_MODEL_CHARS = 128;
/** 与 core 的 MAX_QUOTE_CHARS 对齐后再留一点余量；真正的截断在 prompt 层做 */
const MAX_QUOTE_WIRE_CHARS = 20_000;
const MAX_QUESTION_WIRE_CHARS = 4_000;

/**
 * Base URL 校验。
 *
 * **默认只允许 https**——凭据会随每个请求发出去，明文 http 等于把 key 广播出去。
 * 唯一例外是回环地址：Ollama / vLLM 这类本地端点用的就是 `http://localhost:11434`，
 * 而回环流量不出网卡，没有中间人。
 *
 * 与 `isAllowedExternalUrl` 一样拒绝 userinfo——`https://user:secret@host/`
 * 这种形式会让凭据出现在日志、错误和 Referer 里。
 */
export function isAllowedAiBaseUrl(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_BASE_URL_CHARS) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  if (url.hostname === "") return false;
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  return isLoopbackHost(url.hostname);
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "::1" || host === "[::1]") return true;
  // 整个 127.0.0.0/8 都是回环
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

export function readAiSettingsSaveArgs(value: unknown): AiSettingsSaveArgs {
  const record = readRecord(value);
  if (!record) throw new InputError("AI 设置格式无效");

  const protocol = record.protocol;
  if (protocol !== "anthropic" && protocol !== "openai") throw new InputError("协议无效");

  const baseUrl = record.baseUrl;
  if (typeof baseUrl !== "string" || !isAllowedAiBaseUrl(baseUrl)) {
    throw new InputError("Base URL 无效：必须是 https，或指向本机的 http");
  }

  const apiKey = record.apiKey;
  if (typeof apiKey !== "string" || apiKey.trim() === "" || apiKey.length > MAX_API_KEY_CHARS) {
    throw new InputError("API key 无效");
  }

  const model = record.model;
  if (typeof model !== "string" || model.trim() === "" || model.length > MAX_MODEL_CHARS) {
    throw new InputError("模型名无效");
  }

  // 缺省视为官方方式——与加这个字段之前的行为一致，老配置升级后不变
  const authStyle = record.authStyle ?? DEFAULT_AI_AUTH_STYLE;
  if (!isAiAuthStyle(authStyle)) throw new InputError("认证方式无效");

  return { protocol, baseUrl, apiKey, model, authStyle };
}

export function readAiAskArgs(value: unknown): AiAskArgs {
  const record = readRecord(value);
  if (!record) throw new InputError("提问参数无效");

  const requestId = record.requestId;
  if (typeof requestId !== "string" || !/^[0-9a-f]{8,32}$/.test(requestId)) {
    throw new InputError("requestId 无效");
  }

  const bookId = readBookId(record.bookId);

  const chapterPath = record.chapterPath;
  if (
    typeof chapterPath !== "string" ||
    chapterPath.length === 0 ||
    chapterPath.length > 4096 ||
    chapterPath.includes("\0")
  ) {
    throw new InputError("章节路径无效");
  }

  const quote = record.quote;
  if (typeof quote !== "string" || quote.trim() === "" || quote.length > MAX_QUOTE_WIRE_CHARS) {
    throw new InputError("引文无效");
  }

  const question = record.question;
  if (typeof question !== "string" || question.length > MAX_QUESTION_WIRE_CHARS) {
    throw new InputError("问题过长");
  }

  return { requestId, bookId, chapterPath, quote, question };
}
