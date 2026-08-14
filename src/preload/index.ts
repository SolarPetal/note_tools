/**
 * preload：渲染进程与主进程之间唯一的桥。
 *
 * contextIsolation 开着，渲染进程拿不到 Node——它只能通过这里暴露的几个方法
 * 跟主进程说话。文件路径一律不外泄，渲染进程只认 bookId 和章节相对路径。
 */

import { contextBridge, ipcRenderer } from "electron";
import type {
  AiAskArgs,
  AiChunkWire,
  AiSettingsSaveArgs,
  AiSettingsViewWire,
  AnnotationWire,
  ShelfItemWire,
  BookWire,
  ChapterSaveResult,
  ExportAnnotatedEpubResultWire,
  ExportExcerptResultWire,
  NtApi,
  ReadingStateWire,
  SearchAnnotationsArgs,
  SearchAnnotationsResultWire,
} from "../shared/ipc.js";

const api: NtApi = {
  pickAndOpenBook: (): Promise<BookWire | null> => ipcRenderer.invoke("book:pickAndOpen"),
  openBookById: (bookId: string): Promise<BookWire> => ipcRenderer.invoke("book:openById", bookId),
  listShelf: (): Promise<ShelfItemWire[]> => ipcRenderer.invoke("book:list"),
  deleteBook: (bookId: string): Promise<boolean> => ipcRenderer.invoke("book:delete", bookId),
  searchAnnotations: (args: SearchAnnotationsArgs): Promise<SearchAnnotationsResultWire> =>
    ipcRenderer.invoke("search:annotations", args),
  exportBook: (bookId: string): Promise<ExportAnnotatedEpubResultWire | null> =>
    ipcRenderer.invoke("book:export", bookId),
  exportExcerpt: (bookId: string): Promise<ExportExcerptResultWire | null> =>
    ipcRenderer.invoke("book:exportExcerpt", bookId),

  saveChapter: (
    bookId: string,
    chapterPath: string,
    xhtml: string,
  ): Promise<ChapterSaveResult> =>
    ipcRenderer.invoke("chapter:save", { bookId, chapterPath, xhtml }),

  listAnnotations: (bookId: string): Promise<AnnotationWire[]> =>
    ipcRenderer.invoke("annotations:list", bookId),

  loadState: (bookId: string): Promise<ReadingStateWire | null> =>
    ipcRenderer.invoke("state:load", bookId),
  saveState: (bookId: string, chapterIndex: number, scrollRatio: number): Promise<void> =>
    ipcRenderer.invoke("state:save", { bookId, chapterIndex, scrollRatio }),
  snapshotState: (bookId: string, chapterIndex: number, scrollRatio: number): void =>
    ipcRenderer.send("state:snapshot", { bookId, chapterIndex, scrollRatio }),

  openExternal: (url: string): Promise<void> => ipcRenderer.invoke("external:open", url),

  aiGetSettings: (): Promise<AiSettingsViewWire> => ipcRenderer.invoke("ai:settings:get"),
  aiSaveSettings: (args: AiSettingsSaveArgs): Promise<AiSettingsViewWire> =>
    ipcRenderer.invoke("ai:settings:save", args),
  aiClearSettings: (): Promise<AiSettingsViewWire> => ipcRenderer.invoke("ai:settings:clear"),
  aiAsk: (args: AiAskArgs): Promise<void> => ipcRenderer.invoke("ai:ask", args),
  aiCancel: (): void => ipcRenderer.send("ai:cancel"),

  /**
   * 订阅流式回答。
   *
   * ⚠ 刻意**不把 IpcRendererEvent 递给回调**——那个对象带着 `sender`，
   * 等于把一个可以往主进程发任意消息的能力漏进渲染进程。只传业务参数。
   */
  onAiChunk: (handler: (requestId: string, chunk: AiChunkWire) => void): (() => void) => {
    const listener = (_event: unknown, requestId: string, chunk: AiChunkWire): void =>
      handler(requestId, chunk);
    ipcRenderer.on("ai:chunk", listener);
    return () => ipcRenderer.removeListener("ai:chunk", listener);
  },

  /** macOS 应用菜单里的「AI 设置…」（Cmd+,）。同样不把事件对象递出去 */
  onOpenSettings: (handler: () => void): (() => void) => {
    const listener = (): void => handler();
    ipcRenderer.on("menu:open-settings", listener);
    return () => ipcRenderer.removeListener("menu:open-settings", listener);
  },
};

contextBridge.exposeInMainWorld("nt", api);
