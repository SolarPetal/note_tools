/**
 * Electron 主进程。
 *
 * ## 为什么要自定义协议，不直接用 file://
 *
 * 划线要在 iframe 的**真实 DOM** 上做（所见即所得），这就要求主页面能访问
 * `iframe.contentDocument`——而这需要同源。两个 `file://` URL 在 Chromium 里
 * 是互不相同的 opaque origin，拿不到 contentDocument。
 *
 * 所以注册 `nt://local/...`，把主页面和书页放在同一个 host 下，同源问题消失，
 * 也不用去关 webSecurity 这种自毁式开关。
 *
 * ## 为什么 XHTML 必须以 application/xhtml+xml 返回
 *
 * 若用 text/html 宽容模式解析，浏览器会自动补全标签、把 `<br/>` 变 `<br>`；
 * 我们改完 DOM 再 XMLSerializer 序列化写回，产出的就可能不是合法 XML——
 * 书从此坏掉，而且是静默的。严格模式下有问题会立刻暴露，这正是我们要的。
 */

import {
  app,
  BrowserWindow,
  protocol,
  ipcMain,
  dialog,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type OpenDialogOptions,
  type SaveDialogOptions,
} from "electron";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  openBook,
  listShelf,
  deleteBook,
  sweepLibraryResidue,
  loadReadingState,
  saveReadingState,
  type BookMeta,
  type ShelfItem,
} from "../core/library/library.js";
import { loadStore, refreshStoreFromWorkspace } from "../core/annotate/store.js";
import { clearAiSettings, loadAiSettings, saveAiSettings, toView } from "./ai-settings.js";
import { cancelAiForContents, cancelAiRequest, runAiAsk } from "./ai-service.js";
import { installApplicationMenu } from "./menu.js";
import { exportAnnotatedEpub } from "../core/export/export.js";
import { exportExcerptEpub } from "../core/export/excerpt.js";
import { searchAnnotations } from "../core/search/annotations.js";
import { isHlColor } from "../core/epub/marks.js";

/**
 * 检索返回上限。
 *
 * 挑 200 是因为「翻不完的结果」本身就没意义——真要 200 条以上，用户该做的是
 * 把检索词写具体些。超出部分不返回，但 `total` 仍是真实总数，UI 会明说
 * 「显示前 N 条，共 M 条」，不做静默截断。
 */
const SEARCH_RESULT_LIMIT = 200;
import {
  APP_DOCUMENT_URL,
  BOOK_DOCUMENT_CSP,
  type BookWire,
  readAiAskArgs,
  readAiSettingsSaveArgs,
  type ShelfItemWire,
  type StateSaveArgs,
  expectNoArguments,
  expectOneArgument,
  isAllowedExternalUrl,
  isBookId,
  isTrustedAppUrl,
  isTrustedIpcContext,
  normalizePackagePath,
  parseBookResourceUrl,
  readAllowedExternalUrl,
  readBookId,
  readChapterSaveArgs,
  readSearchAnnotationsArgs,
  InputError,
  readReadingState,
  readStateSaveArgs,
  safeExportFileName,
} from "../shared/ipc.js";
import { runBookExclusive } from "./book-mutex.js";
import { saveChapterTransactional } from "./chapter-save.js";
import { mimeOf } from "./mime.js";
import {
  PUBLIC_PROTOCOL_ERROR_BODY,
  describeMainError,
  makePublicIpcError,
  makePublicInputError,
} from "./public-error.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** 打包后 renderer 与 main 同级 */
const RENDERER_DIR = path.join(__dirname, "renderer");

const SCHEME = "nt";
const HOST = "local";

/** bookId → 已打开的书。渲染进程只传 id，路径映射全在主进程做，防止越界读文件 */
const opened = new Map<string, BookMeta>();
/** webContents.id → renderer 最后一次同步上报的阅读位置（只驻内存，关闭时落盘）。 */
const latestReadingStates = new Map<number, StateSaveArgs>();

let libraryDir = "";

/**
 * 编译期把 core 的 `ShelfItem` 与 wire 的 `ShelfItemWire` 焊在一起。
 *
 * `shared/ipc.ts` 刻意零依赖（它的校验逻辑要能脱离一切直接跑 Vitest），所以两份
 * 声明无法互相 import。这条断言是唯一能挡住它们各自漂移的东西——`book:list` 直接
 * 把 core 的结果当 wire 返回，一旦字段对不上，`npm run typecheck` 立刻失败。
 * `ChapterInfo` 也是同样的双声明，那份至今没有这层保护。
 */
type AssertAssignable<T extends U, U> = T;
type _ShelfWireContract = AssertAssignable<ShelfItem, ShelfItemWire>;

protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
]);

app.whenReady().then(async () => {
  libraryDir = path.join(app.getPath("userData"), "books");
  await fs.mkdir(libraryDir, { recursive: true });

  // ⚠ 必须在 registerIpc / createWindow **之前**——也就是任何导入可能开始之前。
  // openBook 用 mkdtemp 建 `.import-*` 候选目录，运行期清扫会把正在进行的导入删掉。
  // 这里清的是上一次删书没删干净的 `.trash-*`，以及导入中途崩溃留下的 `.import-*`。
  await sweepLibraryResidue(libraryDir);

  protocol.handle(SCHEME, handleRequest);
  registerIpc();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: "#faf8f4",
    title: "note-tools",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const ses = win.webContents.session;
  ses.setPermissionCheckHandler(() => false);
  ses.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));

  void win.loadURL(APP_DOCUMENT_URL);
  installCloseStateFlush(win);
  // macOS 上没有菜单就没有 Cmd+C/V/Q——批注框会没法复制粘贴
  installApplicationMenu(win);

  // 主页面只能留在唯一的 app document；书页 iframe 只能在已打开书的章节白名单内跳转。
  win.webContents.on("will-navigate", (event) => {
    if (!isTrustedAppUrl(event.url)) event.preventDefault();
  });
  win.webContents.on("will-frame-navigate", (event) => {
    const allowed = event.isMainFrame
      ? isTrustedAppUrl(event.url)
      : isAllowedBookFrameNavigation(event.url);
    if (!allowed) event.preventDefault();
  });

  // 外部链接扔给系统浏览器，别在阅读窗口里跳走
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) void shell.openExternal(url).catch(() => {});
    return { action: "deny" };
  });
}

// ---------------------------------------------------------------------------
// 协议处理
// ---------------------------------------------------------------------------


async function handleRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (
    url.protocol !== `${SCHEME}:` ||
    url.hostname !== HOST ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return new Response("bad origin", { status: 400 });
  }

  try {
    const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const kind = segments.shift();

    if (kind === "app") {
      return await serveFile(RENDERER_DIR, segments.join("/"), false);
    }
    if (kind === "book") {
      const bookId = segments.shift();
      const meta = isBookId(bookId) ? opened.get(bookId) : undefined;
      if (!meta) return new Response("book not open", { status: 404 });
      return await serveFile(meta.root, segments.join("/"), true);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return new Response("not found", { status: 404 });
    console.error(`[protocol] ${describeMainError(err)}`);
    return new Response(PUBLIC_PROTOCOL_ERROR_BODY, { status: 500 });
  }
  return new Response("not found", { status: 404 });
}

/**
 * @param asXhtml true = 书页，按严格 XHTML 返回；false = 应用界面，按 HTML5 返回。
 *   同一个 `.html` 扩展名两种用途，判错任意一边都会出事，详见 mime.ts。
 */
async function serveFile(rootDir: string, relative: string, asXhtml: boolean): Promise<Response> {
  // 路径穿越防护：解析后必须仍在 rootDir 之内
  const abs = path.resolve(rootDir, relative);
  const rel = path.relative(rootDir, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return new Response("forbidden", { status: 403 });
  }

  const data = await fs.readFile(abs);
  const type = mimeOf(path.extname(abs), asXhtml);
  const headers: Record<string, string> = {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
  if (asXhtml) {
    headers["content-security-policy"] = BOOK_DOCUMENT_CSP;
    headers["cross-origin-resource-policy"] = "same-origin";
  }
  return new Response(new Uint8Array(data), {
    headers,
  });
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function registerIpc(): void {
  handleTrustedIpc("book:pickAndOpen", async (event, rawArgs) => {
    expectNoArguments(rawArgs);
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = {
      title: "选择要读的 EPUB",
      filters: [{ name: "EPUB 电子书", extensions: ["epub"] }],
      properties: ["openFile"],
    };
    const result = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options);
    const epubPath = result.canceled ? undefined : result.filePaths[0];
    if (!epubPath) return null;
    const { meta, warnings } = await openAndRemember(epubPath);
    return toWire(meta, warnings);
  });

  handleTrustedIpc("book:list", async (_event, rawArgs) => {
    expectNoArguments(rawArgs);
    // isBookId 是第二道防线：挡掉 `.import-*` 之类混进来的非法目录名
    return (await listShelf(libraryDir)).filter((item) => isBookId(item.id));
  });

  handleTrustedIpc("book:delete", async (_event, rawArgs) => {
    const bookId = readBookId(expectOneArgument(rawArgs));

    // ⚠ 这一行必须**同步执行、且先于 runBookExclusive 排队**，顺序不能动。
    //
    // 所有写路径（chapter:save / state:save / export / 关闭握手）都先 opened.get()，
    // 取不到就 throw 或 return。摘掉之后新来的写入立刻被挡下；而在此之前已经排进
    // mutex 的写入仍会先跑完、再轮到删除——两个方向都是对的。
    //
    // 挪进 runBookExclusive 回调里就会开一个窗口：在「删除已排队、尚未执行」的那段
    // 异步间隙里到达的 chapter:save 仍能取到 meta，排到删除之后，再用 stale meta 调
    // saveStore——而 saveStore 自带 mkdir(recursive)，会把刚删掉的目录重新建出来，
    // 书架上冒出一本只有半个 index.json 的幽灵书。
    opened.delete(bookId);

    return runBookExclusive(bookId, () => deleteBook(libraryDir, bookId));
  });

  handleTrustedIpc("book:openById", async (_event, rawArgs) => {
    const bookId = readBookId(expectOneArgument(rawArgs));
    const cached = opened.get(bookId);
    if (cached) return toWire(cached);
    const epub = path.join(libraryDir, bookId, "original.epub");
    const { meta, warnings } = await openAndRemember(epub);
    return toWire(meta, warnings);
  });

  handleTrustedIpc("book:export", async (event, rawArgs) => {
    const bookId = readBookId(expectOneArgument(rawArgs));
    const meta = opened.get(bookId);
    if (!meta) throw new Error("书还没打开");

    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: SaveDialogOptions = {
      title: "导出带重点的 EPUB",
      defaultPath: path.join(app.getPath("documents"), safeExportFileName(meta.title)),
      filters: [{ name: "EPUB 电子书", extensions: ["epub"] }],
    };
    const result = owner
      ? await dialog.showSaveDialog(owner, options)
      : await dialog.showSaveDialog(options);
    const destination = result.canceled ? undefined : result.filePath;
    if (!destination) return null;

    return runBookExclusive(meta.id, () =>
      exportAnnotatedEpub({
        workspaceRoot: meta.root,
        opfPath: meta.opfPath,
        bookDir: meta.bookDir,
        destination,
      }),
    );
  });

  handleTrustedIpc("search:annotations", async (_event, rawArgs) => {
    const args = readSearchAnnotationsArgs(expectOneArgument(rawArgs));
    // ⚠ limit 由主进程硬定，不接受渲染进程指定——否则它可以要求「返回十万条」，
    // 那是一条免费的内存放大通道。截断由 truncated / total 如实上报。
    //
    // 纯只读，不碰任何写路径，因此**不需要 book mutex**：跟正在保存的书并发
    // 检索最多读到略旧的 index.json，而 index.json 本来就是可重建的冗余索引。
    return searchAnnotations(libraryDir, {
      query: args.query,
      colors: args.colors.filter(isHlColor),
      limit: SEARCH_RESULT_LIMIT,
    });
  });

  handleTrustedIpc("book:exportExcerpt", async (event, rawArgs) => {
    const bookId = readBookId(expectOneArgument(rawArgs));
    const meta = opened.get(bookId);
    if (!meta) throw new Error("书还没打开");

    const owner = BrowserWindow.fromWebContents(event.sender);
    const options: SaveDialogOptions = {
      title: "导出摘录本",
      defaultPath: path.join(
        app.getPath("documents"),
        safeExportFileName(meta.title, "-excerpt.epub"),
      ),
      filters: [{ name: "EPUB 电子书", extensions: ["epub"] }],
    };
    const result = owner
      ? await dialog.showSaveDialog(owner, options)
      : await dialog.showSaveDialog(options);
    const destination = result.canceled ? undefined : result.filePath;
    if (!destination) return null;

    return runBookExclusive(meta.id, () =>
      exportExcerptEpub({
        workspaceRoot: meta.root,
        opfPath: meta.opfPath,
        bookDir: meta.bookDir,
        destination,
        // ⚠ 书名、作者、版本一律从主进程的 meta 取，不接受渲染进程自称的值——
        // 与 ai:ask 同一条口径：渲染进程只递 bookId
        bookId: meta.id,
        title: meta.title,
        creator: meta.creator,
        version: meta.epubVersion.startsWith("2") ? "2.0" : "3.0",
      }),
    );
  });

  /**
   * 保存一章。
   *
   * ⚠ 写盘前先跑零篡改断言——渲染进程的 DOM 操作要是出了岔子，
   * 宁可拒绝保存，也不能把用户的书写坏。这是整条链路上最后一道闸。
   */
  handleTrustedIpc("chapter:save", async (_event, rawArgs) => {
    const args = readChapterSaveArgs(expectOneArgument(rawArgs));
    const meta = opened.get(args.bookId);
    if (!meta) throw new Error("书还没打开");

    return runBookExclusive(meta.id, () =>
      saveChapterTransactional(meta, {
        chapterPath: args.chapterPath,
        xhtml: args.xhtml,
      }),
    );
  });

  handleTrustedIpc("annotations:list", async (_event, rawArgs) => {
    const bookId = readBookId(expectOneArgument(rawArgs));
    const meta = opened.get(bookId);
    if (!meta) throw new Error("书还没打开");
    const store = await loadStore(path.join(meta.bookDir, "index.json"));
    return store?.annotations ?? [];
  });

  handleTrustedIpc("state:load", async (_event, rawArgs) => {
    const bookId = readBookId(expectOneArgument(rawArgs));
    const meta = opened.get(bookId);
    if (!meta) return null;
    return readReadingState(await loadReadingState(meta.bookDir), meta.chapters.length);
  });

  handleTrustedIpc("state:save", async (event, rawArgs) => {
    const args = readStateSaveArgs(expectOneArgument(rawArgs));
    const meta = opened.get(args.bookId);
    if (!meta) return;
    if (args.chapterIndex >= meta.chapters.length) throw new Error("chapterIndex 超出范围");
    latestReadingStates.set(event.sender.id, args);
    await runBookExclusive(meta.id, () =>
      saveReadingState(meta.bookDir, {
        chapterIndex: args.chapterIndex,
        scrollRatio: args.scrollRatio,
        updatedAt: new Date().toISOString(),
      }),
    );
  });

  onTrustedIpc("state:snapshot", (event, rawArgs) => {
    const args = readStateSaveArgs(expectOneArgument(rawArgs));
    const meta = opened.get(args.bookId);
    if (!meta || args.chapterIndex >= meta.chapters.length) return;
    latestReadingStates.set(event.sender.id, args);
  });

  handleTrustedIpc("external:open", async (_event, rawArgs) => {
    const target = readAllowedExternalUrl(expectOneArgument(rawArgs));
    await shell.openExternal(target);
  });

  // ---- AI ----
  // 网络调用全部在主进程。渲染进程的 connect-src 'none' 一个字都不改，
  // API key 也一次都不进渲染进程——只回 toView() 的脱敏形态。

  handleTrustedIpc("ai:settings:get", async (_event, rawArgs) => {
    expectNoArguments(rawArgs);
    return toView(await loadAiSettings());
  });

  handleTrustedIpc("ai:settings:save", async (_event, rawArgs) => {
    const args = readAiSettingsSaveArgs(expectOneArgument(rawArgs));
    await saveAiSettings(args);
    return toView(args);
  });

  handleTrustedIpc("ai:settings:clear", async (_event, rawArgs) => {
    expectNoArguments(rawArgs);
    cancelAiRequest();
    await clearAiSettings();
    return toView(null);
  });

  handleTrustedIpc("ai:ask", async (event, rawArgs) => {
    const args = readAiAskArgs(expectOneArgument(rawArgs));
    const settings = await loadAiSettings();
    if (!settings) throw new Error("还没配置 AI");

    // 书名与章节名从主进程的 opened 里取——渲染进程只传 bookId，
    // 与其它通道一致，不接受它自称的标题
    const meta = opened.get(args.bookId);
    if (!meta) throw new Error("书还没打开");
    const chapter = meta.chapters.find((c) => c.path === args.chapterPath);
    if (!chapter) throw new Error("章节不属于这本书");

    // 不 await：回答通过 ai:chunk 流式推回，这里立刻返回让 UI 进入等待态
    void runAiAsk({
      settings,
      input: {
        bookTitle: meta.title,
        chapterLabel: chapter.label,
        quote: args.quote,
        question: args.question,
      },
      sender: event.sender,
      requestId: args.requestId,
    });
  });

  onTrustedIpc("ai:cancel", () => cancelAiRequest());
}

type TrustedIpcHandler = (
  event: IpcMainInvokeEvent,
  args: readonly unknown[],
) => unknown | Promise<unknown>;

function handleTrustedIpc(channel: string, handler: TrustedIpcHandler): void {
  ipcMain.handle(channel, async (event, ...args: unknown[]) => {
    try {
      assertTrustedIpcSender(event);
      return await handler(event, args);
    } catch (err) {
      console.error(`[ipc:${channel}] ${describeMainError(err)}`);
      // 输入校验错误原样回传——它说的是渲染进程自己刚递来的参数，不含路径与凭据，
      // 而且是用户修正输入的唯一线索。其余一律退回通道级固定文案。
      throw err instanceof InputError
        ? makePublicInputError(err.message)
        : makePublicIpcError(channel);
    }
  });
}

type TrustedIpcListener = (
  event: IpcMainEvent,
  args: readonly unknown[],
) => void;

function onTrustedIpc(channel: string, listener: TrustedIpcListener): void {
  ipcMain.on(channel, (event, ...args: unknown[]) => {
    try {
      assertTrustedIpcSender(event);
      listener(event, args);
    } catch {
      // 单向 IPC 没有可 reject 的 Promise；不可信/畸形消息直接丢弃，不能让 Main 崩溃。
    }
  });
}

function assertTrustedIpcSender(event: IpcMainInvokeEvent | IpcMainEvent): void {
  const frame = event.senderFrame;
  if (
    !frame ||
    !isTrustedIpcContext({
      senderUrl: event.sender.getURL(),
      frameUrl: frame.url,
      isMainFrame: frame === event.sender.mainFrame,
    })
  ) {
    throw new Error("拒绝来自非应用主页面的 IPC");
  }
}

/** 排空写队列的墙钟上限。I/O 卡死时宁可丢最后一笔，也不能让应用关不掉 */
const CLOSE_DRAIN_TIMEOUT_MS = 5_000;

function installCloseStateFlush(win: BrowserWindow): void {
  const contentsId = win.webContents.id;
  let flushing = false;

  win.on("close", (event) => {
    if (flushing) {
      event.preventDefault();
      return;
    }
    // 无条件拦一次：从前只在「有阅读位置要存」时才拦，于是「划完重点立刻关窗」
    // 这条路径上，还在飞的 chapter:save 会被 destroy 掐断，那处标注真的丢。
    event.preventDefault();
    flushing = true;
    void finishBeforeClose(win, contentsId).finally(() => {
      latestReadingStates.delete(contentsId);
      if (!win.isDestroyed()) win.destroy();
    });
  });

  win.webContents.once("destroyed", () => {
    latestReadingStates.delete(contentsId);
    cancelAiForContents(contentsId); // 别往已死的 webContents 推包
  });
}

async function finishBeforeClose(win: BrowserWindow, contentsId: number): Promise<void> {
  // ① 先排空标注写入。标注是用户真正在乎的东西，排在阅读位置前面。
  await withDeadline(drainBookWrites(), CLOSE_DRAIN_TIMEOUT_MS);

  // ② 再落最后的阅读位置
  const snapshot = latestReadingStates.get(contentsId);
  const meta = snapshot ? opened.get(snapshot.bookId) : undefined;
  if (!snapshot || !meta || snapshot.chapterIndex >= meta.chapters.length) return;
  await flushLatestReadingState(win, meta.id);
}

/**
 * 等所有 in-flight 的 `chapter:save` 落完。
 *
 * 不需要新机制——拿到某本书的 mutex 就等于「它的写队列已经空了」。
 * `runBookExclusive` 的尾链永不 reject，所以这里不会被前一笔失败带塌。
 */
async function drainBookWrites(): Promise<void> {
  await Promise.allSettled(
    [...opened.keys()].map((bookId) => runBookExclusive(bookId, () => undefined)),
  );
}

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([work, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function flushLatestReadingState(win: BrowserWindow, initialBookId: string): Promise<void> {
  let lastSaved = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshot = latestReadingStates.get(win.webContents.id);
    if (!snapshot || snapshot.bookId !== initialBookId) return;
    const signature = `${snapshot.bookId}:${snapshot.chapterIndex}:${snapshot.scrollRatio}`;
    if (signature === lastSaved) return;

    const meta = opened.get(snapshot.bookId);
    if (!meta || snapshot.chapterIndex >= meta.chapters.length) return;
    try {
      await runBookExclusive(meta.id, () =>
        saveReadingState(meta.bookDir, {
          chapterIndex: snapshot.chapterIndex,
          scrollRatio: snapshot.scrollRatio,
          updatedAt: new Date().toISOString(),
        }),
      );
      lastSaved = signature;
    } catch {
      // 关闭前最多做三次真实写入；临时 I/O 失败不能被误记成已保存。
    }
  }
}

async function openAndRemember(epubPath: string): Promise<{ meta: BookMeta; warnings: string[] }> {
  const meta = await openBook(epubPath, libraryDir);
  let warnings: string[] = [];

  // XHTML 是真相：每次打开都在同书锁内刷新索引，修复上次进程可能留下的
  // 「新章节 + 旧 index」crash window。初始化成功后才进入 opened 缓存，
  // 避免失败后的 cached fast path 永久绕过修复。
  await runBookExclusive(meta.id, async () => {
    const result = await refreshStoreFromWorkspace(
      meta.root,
      meta.opfPath,
      path.join(meta.bookDir, "index.json"),
      meta.fingerprint,
    );
    // 从前这里丢弃了返回值。某章 XHTML 解析失败时，该章标注会从侧栏、计数和导出里
    // 一起消失，而 warning 被吞掉——用户毫不知情。现在递到 UI 去。
    warnings = result.warnings;
    opened.set(meta.id, meta);
  });

  return { meta, warnings };
}

function isAllowedBookFrameNavigation(targetUrl: string): boolean {
  const location = parseBookResourceUrl(targetUrl);
  if (!location) return false;
  const meta = opened.get(location.bookId);
  if (!meta) return false;

  return meta.chapters.some(
    (chapter) => normalizePackagePath(chapter.path) === location.resourcePath,
  );
}

/** 传给渲染进程的精简结构：绝对路径一律不外泄 */
function toWire(meta: BookMeta, warnings: string[] = []): BookWire {
  // root / opfPath / bookDir / fingerprint 一律不过桥——绝对路径只存在于主进程
  return {
    id: meta.id,
    title: meta.title,
    creator: meta.creator,
    epubVersion: meta.epubVersion,
    reused: meta.reused,
    chapters: meta.chapters,
    warnings,
  };
}
