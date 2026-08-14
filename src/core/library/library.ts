/**
 * 书库管理。
 *
 * ## 「下次接着看，重点还在」是怎么实现的
 *
 * 打开一本书时先算内容指纹当 book id。若 `books/<id>/workspace` 已存在，
 * **直接复用**——那里面的 XHTML 已经带着上次划的高亮和批注了。
 * 不需要"恢复标注"这一步，因为标注就烧在书里，从来没离开过。
 *
 * 这是「高亮直接写进 XHTML」这个设计最大的红利：持久化是免费的。
 *
 * ## 目录布局
 *
 * ```
 * <libraryDir>/
 *   <bookId>/
 *     original.epub          原书，只读，保命用
 *     workspace/             解包副本，标记写这里
 *     index.json             标注索引（冗余，可重建）
 *     reading-state.json     读到哪儿了
 * ```
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { locateWorkspaceOpf, unpackEpub } from "../epub/ocf.js";
import { parseOpf, spineHrefs, resolveHref, type OpfDoc } from "../epub/opf.js";
import { parseNcx, parseNav, flattenToc, hrefPath } from "../epub/toc.js";
import { fingerprintWorkspace, matchBooks, type BookFingerprint } from "../book/fingerprint.js";
import {
  decodeEpubPathRef,
  EpubPathError,
  resolvePackageHref,
  toWorkspacePath,
} from "../epub/paths.js";

export interface ChapterInfo {
  /** 相对 OPF 所在目录，与 manifest 的 href 一致 */
  href: string;
  /** 相对 workspace 根目录，渲染进程用它拼 URL */
  path: string;
  label: string;
  index: number;
}

export interface BookMeta {
  id: string;
  title: string;
  creator: string;
  epubVersion: string;
  /** workspace 绝对路径 */
  root: string;
  opfPath: string;
  bookDir: string;
  chapters: ChapterInfo[];
  fingerprint: BookFingerprint;
  /** 本次是复用了已有 workspace（说明之前读过），还是全新导入 */
  reused: boolean;
}

export interface ReadingState {
  /** 上次读到第几章（chapters 的 index） */
  chapterIndex: number;
  /** 章内滚动位置，0~1 */
  scrollRatio: number;
  updatedAt: string;
}

/** 同一进程内按 book id 串行提交，避开 Windows 对目录 rename 冲突返回 EPERM 的歧义。 */
const bookCommitTails = new Map<string, Promise<void>>();

/**
 * 打开一本 EPUB。已读过的书会复用既有 workspace，标注原样还在。
 */
export async function openBook(epubPath: string, libraryDir: string): Promise<BookMeta> {
  await fs.mkdir(libraryDir, { recursive: true });
  // 候选目录与最终 bookDir 位于同一文件系统，整目录 rename 才能成为原子提交。
  const candidateDir = await fs.mkdtemp(path.join(libraryDir, ".import-"));
  const candidateWorkspace = path.join(candidateDir, "workspace");
  let committed = false;

  try {
    const staged = await unpackEpub(epubPath, candidateWorkspace);
    const incomingFingerprint = await fingerprintWorkspace(staged.root, staged.opfPath);
    const incomingOpf = await readWorkspaceOpf(candidateWorkspace, staged.opfPath);
    const incomingChapters = await buildChapters(
      candidateWorkspace,
      staged.opfPath,
      incomingOpf,
    );
    const bookDir = path.join(libraryDir, incomingFingerprint.id);

    return await withBookCommitLock(incomingFingerprint.id, async () => {
      if (await statOrNull(bookDir)) {
        return await loadExistingBook(bookDir, incomingFingerprint, epubPath);
      }

      // 原书与 workspace 一起准备完毕，再把整个候选目录一次性提交。
      await fs.copyFile(epubPath, path.join(candidateDir, "original.epub"));

      try {
        await fs.rename(candidateDir, bookDir);
        committed = true;
      } catch (err) {
        if (!isConcurrentWinnerError(err)) throw err;
        // 跨进程场景下另一个导入先完成；只接受完整且 fingerprint 相同的胜者。
        return await loadExistingBook(bookDir, incomingFingerprint, epubPath);
      }

      const workspace = path.join(bookDir, "workspace");
      return {
        id: incomingFingerprint.id,
        title: incomingFingerprint.title || path.basename(epubPath, ".epub"),
        creator: incomingFingerprint.creator,
        epubVersion: incomingOpf.version,
        root: workspace,
        opfPath: staged.opfPath,
        bookDir,
        chapters: incomingChapters,
        fingerprint: incomingFingerprint,
        reused: false,
      };
    });
  } finally {
    if (!committed) {
      await fs.rm(candidateDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function loadExistingBook(
  bookDir: string,
  incomingFingerprint: BookFingerprint,
  epubPath: string,
): Promise<BookMeta> {
  const bookStat = await statOrNull(bookDir);
  if (!bookStat?.isDirectory()) throw incompleteBookError(bookDir, "bookDir 不是目录");

  const workspace = path.join(bookDir, "workspace");
  const workspaceStat = await statOrNull(workspace);
  const originalStat = await statOrNull(path.join(bookDir, "original.epub"));
  if (!workspaceStat?.isDirectory()) {
    throw incompleteBookError(bookDir, "缺少 workspace 目录");
  }
  if (!originalStat?.isFile()) {
    throw incompleteBookError(bookDir, "缺少 original.epub");
  }

  let opfPath: string;
  try {
    opfPath = await locateWorkspaceOpf(workspace);
  } catch (err) {
    if (isMissingFileError(err)) {
      throw incompleteBookError(bookDir, "workspace 缺少 container.xml 或 OPF");
    }
    throw err;
  }

  const fingerprint = await fingerprintWorkspace(workspace, opfPath);
  if (fingerprint.contentHash !== incomingFingerprint.contentHash) {
    throw new Error(
      `书库目录 ${bookDir} 的完整 fingerprint 与导入文件不一致，拒绝复用`,
    );
  }

  const opf = await readWorkspaceOpf(workspace, opfPath);
  const chapters = await buildChapters(workspace, opfPath, opf);

  return {
    id: fingerprint.id,
    title: fingerprint.title || path.basename(epubPath, ".epub"),
    creator: fingerprint.creator,
    epubVersion: opf.version,
    root: workspace,
    opfPath,
    bookDir,
    chapters,
    fingerprint,
    reused: true,
  };
}

/**
 * 书架条目。
 *
 * 全部字段都从磁盘直取，**不需要把书打开**——`annotations:list` / `state:load`
 * 都硬要求 `opened.get(bookId)`，书架若走那两条路就得把每本书 `openBook` 一遍
 * （全量解包比对 + 重算指纹），十几本书要等好几秒。
 */
export interface ShelfItem {
  id: string;
  title: string;
  creator: string;
  epubVersion: string;
  /** 内容指纹全文，供同名书分组 */
  contentHash: string;
  /** 总章节数 = spine 长度，进度的分母。读不出来是 0 */
  spineCount: number;
  /** 规范化正文字符数，供分组时比篇幅 */
  textLength: number;
  annotationCount: number;
  /** 读到第几章（0-based）。没读过或越界都归 0 */
  chapterIndex: number;
  /** 章内位置 0~1 */
  scrollRatio: number;
  /** 最近阅读时间（ISO）。没读过是 null */
  lastReadAt: string | null;
}

/** 同一本书的多个版本堆成一组 */
export interface ShelfGroup {
  /** 主条目：最近读过的那本 */
  primary: ShelfItem;
  /** 其它版本，按最近阅读降序 */
  others: ShelfItem[];
}

/**
 * 列出书库里的所有书，连同阅读进度与标注数。
 *
 * 只读两个 JSON：`index.json`（`spineCount` 与标注数都在里面，本来就要解析）
 * 和 `reading-state.json`（~87 字节）。进度的分母因此是**免费**的。
 *
 * ⚠ 已知上限：`index.json` 含每处标注的完整引文与 48 字上下文，重度标注的书可能
 * 几百 KB。书多到卡顿时再考虑单独的轻量 manifest；当前规模无需优化。
 */
export async function listShelf(libraryDir: string): Promise<ShelfItem[]> {
  await fs.mkdir(libraryDir, { recursive: true });
  const out: ShelfItem[] = [];

  for (const entry of await fs.readdir(libraryDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;

    const bookDir = path.join(libraryDir, entry.name);
    let raw: ShelfIndexShape;
    try {
      raw = JSON.parse(await fs.readFile(path.join(bookDir, "index.json"), "utf8")) as ShelfIndexShape;
    } catch {
      // 没有 index.json 的目录跳过——`.import-*` 候选、或导入中途失败留下的残骸
      continue;
    }

    const book = raw.book ?? {};
    const spineCount = safeCount(book.spineCount);
    // loadReadingState 不做任何校验（它只负责「读不到就返回 null」），所以这里得自己夹
    const state = await loadReadingState(bookDir);

    out.push({
      id: entry.name,
      title: book.title || entry.name,
      creator: book.creator ?? "",
      epubVersion: book.epubVersion ?? "",
      contentHash: book.contentHash ?? "",
      spineCount,
      textLength: safeCount(book.textLength),
      annotationCount: Array.isArray(raw.annotations) ? raw.annotations.length : 0,
      chapterIndex: clampChapter(state?.chapterIndex, spineCount),
      scrollRatio: clampRatio(state?.scrollRatio),
      lastReadAt: readTimestamp(state?.updatedAt),
    });
  }

  return out;
}

/** 阅读进度 0~1。没读过、或章节数读不出来，都算 0 */
export function shelfProgress(
  item: Pick<ShelfItem, "chapterIndex" | "scrollRatio" | "spineCount">,
): number {
  if (item.spineCount <= 0) return 0;
  const read = item.chapterIndex + clampRatio(item.scrollRatio);
  return Math.min(1, Math.max(0, read / item.spineCount));
}

/**
 * 把同一本书的多个版本堆成一组。
 *
 * 用的是 `matchBooks`——它一直定义在 `fingerprint.ts` 里却从没被调用过，
 * 本来就是为这个场景写的：同名同作者、篇幅差 10% 以内 = 同一本书的不同版本。
 *
 * **只影响展示，绝不合并数据**——两个版本的标注各自烧在各自的 workspace 里，
 * 合并等于要动标注，那是这个项目最不该碰的东西。
 */
export function groupShelf(items: readonly ShelfItem[]): ShelfGroup[] {
  const sorted = [...items].sort(byRecency);
  const groups: ShelfGroup[] = [];

  for (const item of sorted) {
    const hit = groups.find((g) => matchBooks(g.primary, item) !== "different");
    if (hit) hit.others.push(item);
    else groups.push({ primary: item, others: [] });
  }

  return groups;
}

/** 最近读过的排前面；从没读过的沉底，按标题稳定排序 */
function byRecency(a: ShelfItem, b: ShelfItem): number {
  const ta = a.lastReadAt ? Date.parse(a.lastReadAt) : -1;
  const tb = b.lastReadAt ? Date.parse(b.lastReadAt) : -1;
  if (ta !== tb) return tb - ta;
  return a.title.localeCompare(b.title);
}

interface ShelfIndexShape {
  book?: {
    title?: string;
    creator?: string;
    epubVersion?: string;
    contentHash?: string;
    spineCount?: number;
    textLength?: number;
  };
  annotations?: unknown[];
}

function safeCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function clampChapter(value: unknown, spineCount: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return 0;
  if (spineCount > 0 && value >= spineCount) return 0; // 换了版本的书，旧位置作废
  return value;
}

function clampRatio(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function readTimestamp(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

export async function loadReadingState(bookDir: string): Promise<ReadingState | null> {
  try {
    return JSON.parse(await fs.readFile(path.join(bookDir, "reading-state.json"), "utf8"));
  } catch {
    return null;
  }
}

export async function saveReadingState(bookDir: string, state: ReadingState): Promise<void> {
  const file = path.join(bookDir, "reading-state.json");
  const candidate = path.join(
    bookDir,
    `.reading-state.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(candidate, "wx");
    await handle.writeFile(JSON.stringify(state, null, 2), "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(candidate, file);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(candidate, { force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 删除
// ---------------------------------------------------------------------------

const TRASH_PREFIX = ".trash-";
const IMPORT_PREFIX = ".import-";

/**
 * 删掉一本书，连同它的 workspace、标注索引与阅读进度。
 *
 * ## 为什么先改名再删
 *
 * `fs.rm(recursive)` 在 Windows 上遇到没释放干净的文件句柄会 EBUSY，而它是
 * **边走边删**的——失败时目录里已经少了一半文件，书架上就留下一本残缺的书。
 *
 * 改名是单次原子 syscall。改完那一刻这本书就从书架上消失了：它不再有
 * `index.json`（`listShelf` 据此跳过），名字也过不了 `isBookId`（`book:list`
 * 据此再滤一道）——与既有的 `.import-*` 候选目录同一套约定。之后的递归删除
 * 纯属打扫卫生，失败了也只是占点磁盘，正确性不受影响；漏下的由
 * {@link sweepLibraryResidue} 在下次启动时收走。
 *
 * ⚠ 调用方必须自己保证串行（`runBookExclusive`）并先把书从 `opened` 里摘掉。
 * 摘除必须**先于**排队：否则一笔迟到的 `saveStore` 会用它自带的
 * `mkdir(recursive)` 把刚删掉的目录重新建出来，留下一本只有半个 index 的幽灵书。
 *
 * @returns 真的删掉了返回 true；本来就不存在返回 false（目标已达成，不算错）
 */
export async function deleteBook(libraryDir: string, bookId: string): Promise<boolean> {
  const dir = resolveBookDir(libraryDir, bookId);
  const trash = path.join(libraryDir, `${TRASH_PREFIX}${randomUUID()}`);

  try {
    await fs.rename(dir, trash);
  } catch (err) {
    if (isMissingEntryError(err)) return false;
    throw err;
  }

  // 到这里书已经不在书架上了。清理是尽力而为，失败不该报给用户。
  await fs.rm(trash, { recursive: true, force: true }).catch(() => {});
  return true;
}

/**
 * 解析并校验书目录路径。
 *
 * 主进程那边 `readBookId` 已经把 bookId 限死成 16 位小写十六进制了，这里是
 * **纵深防御**——core 不该假设调用方一定做过校验，毕竟这个函数的后果是
 * 递归删除。口径与 `export.ts` 的 `assertDestinationAllowed` 一致：不猜、不修，
 * 不合规直接拒。
 */
function resolveBookDir(libraryDir: string, bookId: string): string {
  if (typeof bookId !== "string" || bookId.length === 0) {
    throw new Error("bookId 不能为空");
  }
  // 分隔符、`.`、`..` 一律拒——它们是路径穿越的全部入口
  if (bookId === "." || bookId === ".." || /[\\/]/.test(bookId)) {
    throw new Error(`bookId 非法：${bookId}`);
  }

  const dir = path.resolve(libraryDir, bookId);
  // 解析之后再确认父目录**恰好**是 libraryDir。上面的字符校验已经够了，
  // 但这一步不依赖任何关于 bookId 形态的假设，将来 id 规则变了也还成立。
  if (path.dirname(dir) !== path.resolve(libraryDir)) {
    throw new Error(`bookId 越出书库范围：${bookId}`);
  }
  return dir;
}

/**
 * 清掉书库里的残骸目录：删除留下的 `.trash-*`，以及导入中途崩溃留下的 `.import-*`。
 *
 * ⚠ **只能在启动时、任何导入开始之前调用一次。** `openBook` 用
 * `fs.mkdtemp(libraryDir + "/.import-")` 建候选目录，运行期清扫会把正在进行的
 * 导入直接删掉。
 *
 * 全程 best-effort：书库有残骸不该让应用起不来。
 *
 * @returns 清掉的目录个数
 */
export async function sweepLibraryResidue(libraryDir: string): Promise<number> {
  // 书库有残骸不该让应用起不来：读不出来就当没有
  const entries = await fs.readdir(libraryDir, { withFileTypes: true }).catch(() => []);

  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith(TRASH_PREFIX) && !entry.name.startsWith(IMPORT_PREFIX)) continue;
    try {
      await fs.rm(path.join(libraryDir, entry.name), { recursive: true, force: true });
      removed++;
    } catch {
      // 下次启动再试
    }
  }
  return removed;
}

function isMissingEntryError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

// ---------------------------------------------------------------------------

/**
 * 按 spine 顺序生成章节列表，标题优先取 TOC。
 *
 * spine 里没被 TOC 收录的文件（扉页、版权页之类）取正文里第一个 h1~h3；
 * 再没有就用序号——总之**不能让它从列表里消失**，那等于用户读不到那一页。
 */
async function buildChapters(
  workspace: string,
  opfPath: string,
  opf: OpfDoc,
): Promise<ChapterInfo[]> {
  const labelByPath = new Map<string, string>();

  if (opf.navId) {
    const nav = opf.manifest.find((m) => m.id === opf.navId);
    if (nav) {
      const navPath = resolveHref(opfPath, nav.href);
      const xhtml = await readOptionalText(toWorkspacePath(workspace, navPath));
      if (xhtml !== null) {
        try {
          collectLabels(flattenToc(parseNav(xhtml)), navPath, labelByPath);
        } catch (err) {
          if (err instanceof EpubPathError) throw err;
          // 目录内容损坏时仍可退化为按 spine 展示。
        }
      }
    }
  } else if (opf.ncxId) {
    const ncx = opf.manifest.find((m) => m.id === opf.ncxId);
    if (ncx) {
      const ncxPath = resolveHref(opfPath, ncx.href);
      const xml = await readOptionalText(toWorkspacePath(workspace, ncxPath));
      if (xml !== null) {
        try {
          collectLabels(flattenToc(parseNcx(xml)), ncxPath, labelByPath);
        } catch (err) {
          if (err instanceof EpubPathError) throw err;
          // 目录内容损坏时仍可退化为按 spine 展示。
        }
      }
    }
  }

  const chapters: ChapterInfo[] = [];
  let index = 0;

  for (const href of spineHrefs(opf)) {
    const rel = resolveHref(opfPath, href);
    let label = labelByPath.get(rel) ?? "";
    if (!label) {
      label = (await headingOf(toWorkspacePath(workspace, rel))) || `第 ${index + 1} 节`;
    }
    chapters.push({ href, path: rel, label, index });
    index++;
  }
  return chapters;
}

/** TOC 里的 href 相对**目录文件自己**所在的位置，要换算到 OPF 目录下再匹配 */
function collectLabels(
  entries: ReturnType<typeof flattenToc>,
  tocPath: string,
  out: Map<string, string>,
): void {
  for (const e of entries) {
    const file = hrefPath(e.href);
    if (!file) continue;
    const key = resolvePackageHref(
      tocPath,
      decodeEpubPathRef(file, "TOC href"),
      "TOC href",
    );
    if (!out.has(key)) out.set(key, e.label);
  }
}

/** 从 XHTML 里挖第一个标题当章节名。正则足够——挖不到就退回序号，不值得为它解析整份 DOM */
async function headingOf(file: string): Promise<string> {
  try {
    const xhtml = await fs.readFile(file, "utf8");
    const m = /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(xhtml);
    if (!m?.[1]) return "";
    return m[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
  } catch (err) {
    if (isMissingFileError(err)) return "";
    throw err;
  }
}

async function readWorkspaceOpf(workspace: string, opfPath: string): Promise<OpfDoc> {
  return parseOpf(await fs.readFile(toWorkspacePath(workspace, opfPath), "utf8"));
}

async function readOptionalText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (err) {
    if (isMissingFileError(err)) return null;
    throw err;
  }
}

async function statOrNull(file: string): Promise<Awaited<ReturnType<typeof fs.lstat>> | null> {
  try {
    return await fs.lstat(file);
  } catch (err) {
    if (isMissingFileError(err)) return null;
    throw err;
  }
}

function isMissingFileError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isConcurrentWinnerError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "EEXIST" || code === "ENOTEMPTY";
}

function incompleteBookError(bookDir: string, detail: string): Error {
  return new Error(`书库目录不完整：${bookDir}（${detail}）`);
}

async function withBookCommitLock<T>(bookId: string, action: () => Promise<T>): Promise<T> {
  const previous = bookCommitTails.get(bookId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  bookCommitTails.set(bookId, tail);

  await previous;
  try {
    return await action();
  } finally {
    release();
    if (bookCommitTails.get(bookId) === tail) bookCommitTails.delete(bookId);
  }
}
