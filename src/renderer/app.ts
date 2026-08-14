/**
 * 渲染进程主逻辑。
 *
 * ## 划线为什么在这边做
 *
 * iframe 里的 DOM 就是用户正看着的那份 XHTML。在这里改，屏幕上立刻变色，
 * 所见即所得；改完序列化交给主进程写盘。
 *
 * 用的是 `core/annotate/highlight.ts` —— 和 Node 里跑 500 次模糊测试的**同一份代码**。
 * 当初把它写成零依赖纯 DOM，回报就在这里。
 *
 * ## 失败一定要回滚
 *
 * 主进程写盘前会跑零篡改断言。断言不过 = 拒绝保存，此时屏幕上的高亮必须撤掉，
 * 否则 UI 显示有标注、盘上没有，用户下次打开发现重点没了，还不知道为什么。
 */

import {
  applyHighlight,
  removeHighlight,
  setHighlightColor,
  highlightColorOf,
  OverlapError,
  type TextPos,
} from "../core/annotate/highlight.js";
import { attachNote, detachNote, readNote, spansOfGroup } from "../core/annotate/note.js";
import { HL_PALETTE } from "../core/annotate/palette.js";
import {
  MARK,
  DECOR_PREFIX,
  TEXT_NODE,
  ELEMENT_NODE,
  XHTML_NS,
  READER_STYLE_ID,
  READER_STYLE_MARKER,
  READER_STYLE_MARKER_VALUE,
  looksLikeLeakedReaderCss,
  HL_COLORS,
  DEFAULT_HL_COLOR,
  hlColorClass,
  isHlColor,
  type HlColor,
} from "../core/epub/marks.js";
import {
  normalizePackagePath,
  parseBookResourceUrl,
  type AnnotationWire,
  type BookWire,
  type AiChunkWire,
  type AiSettingsViewWire,
  type AnnotationHitWire,
  type SearchAnnotationsResultWire,
  type ChapterInfo,
  type NtApi,
  type ShelfItemWire,
} from "../shared/ipc.js";
import { decorateAll } from "./codeblock.js";
import { serializeChapterDocument } from "./chapter-serialization.js";
import { ChapterWriteTracker } from "./chapter-write-tracker.js";

declare global {
  interface Window {
    nt: NtApi;
  }
}

/**
 * 四色高亮的 CSS，由配色表生成而不是手写。
 *
 * 手写四遍的话，加第五种颜色时漏掉一条规则不会报错，只会在某个代码块里
 * 悄悄显示成默认色——`DECOR_CODE_PREFIX` 那条注释记着的就是这类教训。
 *
 * 基础 `.nt-hl` 规则仍写死 amber：没有颜色 token 的老高亮走它，观感不变。
 */
const HL_COLOR_CSS = HL_COLORS.map((color) => {
  const p = HL_PALETTE[color];
  const sel = `.${MARK.HL_CLASS}.${hlColorClass(color)}`;
  return `${sel} { background: linear-gradient(transparent 58%, ${p.marker} 58%); border-bottom-color: ${p.border}; }
${sel}.nt-active { background: linear-gradient(transparent 50%, ${p.active} 50%); }
pre.nt-code ${sel} { background: ${p.block}; box-shadow: 0 0 0 1px ${p.ring}; }
.${MARK.HL_CLASS} ${sel} { background: linear-gradient(transparent 34%, ${p.marker} 34%, ${p.marker} 50%, transparent 50%); border-bottom: none; }
pre.nt-code .${MARK.HL_CLASS} ${sel} { background: ${p.block}; box-shadow: inset 0 0 0 1px ${p.border}; }`;
}).join("\n");

/**
 * 注入进 iframe 的阅读样式。
 *
 * 三件事：
 *   ① 消灭横向滚动条——`<pre>` 默认不折行，样本书最长行 120 字符必然溢出
 *   ② 代码块按 IntelliJ Light 配色排版（配纸色正文，不用 Darcula 免得明暗跳变累眼）
 *   ③ 8 空格缩进视觉压缩成 4 格宽——**空格一个没少**，只是显示窄了
 *
 * 特异性说明：书自带的 `.ziti1` 是类选择器(0,1,0)，所以这里一律用
 * `pre.nt-code` 这种「标签+类」(0,1,1) 压过去，不用 !important。
 */
const READER_CSS = `
/* ---------- ① 绝不允许横向滚动 ---------- */
html, body { max-width: 100%; overflow-x: hidden; }
body {
  max-width: 44em;
  margin: 0 auto;
  padding: 32px 28px 96px;
  line-height: 1.9;
  overflow-wrap: break-word;
  /* 大屏上放大字号，而不是放宽正文。
     44em ÷ 16px = 每行 44 个汉字，已经踩在中文舒适行长（30~45 字）的上沿；
     再加宽会让眼睛回行时串行。放大字号则**行长字符数一点不变**，只是字更大、
     块自然变宽，远看也省眼。下限 16px 保证默认窗口下观感一个像素都不动。 */
  font-size: clamp(16px, 1.5vw, 26px);
}
img, svg, video { max-width: 100%; height: auto; }
table { display: block; max-width: 100%; overflow-x: auto; }

/* ---------- ② 代码块：IntelliJ Light ---------- */
pre.nt-code {
  white-space: pre-wrap;          /* 折行，而不是撑出滚动条 */
  overflow-wrap: anywhere;
  word-break: normal;
  background: #f7f8fa;
  border: 1px solid #e2e4e8;
  border-left: 3px solid #b8860b;   /* 纯装饰边框，非文字门槛 3:1，纸上 3.20:1，保留原观感 */
  border-radius: 6px;
  padding: 12px 14px;
  margin: 1.1em 0;
  font-family: "JetBrains Mono", "Cascadia Mono", "Consolas", "Courier New", monospace;
  /* 跟着正文一起缩放。写死 12.5px 的话，正文放大到 26px 时代码会小得像脚注。
     0.78em ≈ 12.5/16，em 在 font-size 里按**父元素**字号解析，正好是 body 的字号。 */
  font-size: 0.78em;
  line-height: 1.6;
  color: #080808;
  tab-size: 4;
}
/* 保列排版：终端输出 / 结果集表格，列对齐本身就是内容，绝不折行。
   长行靠**字号自适应**装下，而不是甩给用户一条横向滚动条。
   排版与语言正交——nt-code-columns 只说明「这块要保列」，不关心它是什么语言。 */
pre.nt-code-columns {
  white-space: pre;
  overflow-x: auto;               /* 兜底：超过最小档位仍装不下时才会露出来 */
  background: #fbfbfa;
}

/* 字号档位。等宽字符宽 ≈ 0.6em，故除数 = 列数 × 0.6。
   可用宽度 = min(视口 - body padding 56px - 纵向滚动条余量 18px, body 的 44em) - pre 自身
   padding 28px 与 border 4px。用 vw 而非 container query：iframe 里 100vw 就是阅读栏宽度，
   不必给 body 加 container-type，也就没有 containment 的副作用。
   上界用 0.78em 而不是写死 12.5px，好让保列的块也跟着正文一起缩放。 */
pre.nt-code-cols-100 { font-size: clamp(8px, calc((min(100vw - 74px, 44em) - 32px) / 60), 0.78em); }
pre.nt-code-cols-120 { font-size: clamp(8px, calc((min(100vw - 74px, 44em) - 32px) / 72), 0.78em); }
pre.nt-code-cols-140 { font-size: clamp(8px, calc((min(100vw - 74px, 44em) - 32px) / 84), 0.78em); }
pre.nt-code-cols-160 { font-size: clamp(8px, calc((min(100vw - 74px, 44em) - 32px) / 96), 0.78em); }

/* IntelliJ Light 语法配色 */
.${DECOR_PREFIX}kw   { color: #0033b3; font-weight: 600; }
.${DECOR_PREFIX}lit  { color: #0033b3; font-weight: 600; }
.${DECOR_PREFIX}str  { color: #067d17; }
.${DECOR_PREFIX}cmt  { color: #6b6b6b; font-style: italic; }  /* 从 #8c8c8c 加深：原来只有 3.16:1 */
.${DECOR_PREFIX}num  { color: #1750eb; }
.${DECOR_PREFIX}ann  { color: #9e880d; }
.${DECOR_PREFIX}type { color: #000000; }

/* 终端会话配色。提示符压灰不抢戏，命令加重，选项用琥珀色跟正文 accent 呼应 */
.${DECOR_PREFIX}prompt { color: #6b6b6b; }  /* 同上 */
.${DECOR_PREFIX}cmd    { color: #0033b3; font-weight: 600; }
.${DECOR_PREFIX}flag   { color: #9e880d; }

/* ---------- ③ 缩进压缩：8 空格 → 4 格宽 ---------- */
/* 负字距把每个空格压到半宽；margin 补偿最后一个空格溢出的间距。
   空格字符本身一个都没动，卸妆后原样还原。
   **只对折行排版生效**：保列的块靠空格撑列对齐，压一下就全错位了。 */
pre.nt-code-wrap .${DECOR_PREFIX}ind { letter-spacing: -0.5ch; margin-right: 0.5ch; }

/* ---------- 标注 ---------- */
.${MARK.HL_CLASS} {
  background: linear-gradient(transparent 58%, #ffe58f 58%);
  border-bottom: 1px solid #d4a017;
  cursor: pointer;
}
.${MARK.HL_CLASS}.nt-active { background: linear-gradient(transparent 50%, #ffd666 50%); }
/* 代码块里的高亮改用整块底色——渐变下划线在深色语法色上看不清 */
pre.nt-code .${MARK.HL_CLASS} {
  background: #fff3bf;
  border-radius: 2px;
  border-bottom: none;
  box-shadow: 0 0 0 1px #e8c65c;
}
/* 叠加区：内层的色带**向上错开一档**，两条带同时可见。
   不做这一步的话内层直接盖住外层，用户根本看不出这里有两处重点——
   而「看不出」正是 DESIGN.md §10 当初拒绝重叠高亮时担心的那类静默问题。
   这条是无色兜底；带颜色的由 HL_COLOR_CSS 生成更高特异性的版本覆盖。 */
.${MARK.HL_CLASS} .${MARK.HL_CLASS} {
  background: linear-gradient(transparent 34%, ${HL_PALETTE.amber.marker} 34%, ${HL_PALETTE.amber.marker} 50%, transparent 50%);
  border-bottom: none;
}
/* 四色覆盖。基础规则是 amber，所以没有颜色 token 的老高亮观感不变 */
${HL_COLOR_CSS}
.${MARK.REF_CLASS} { text-decoration: none; color: #8f6709; font-weight: 700; }  /* 文字需 4.5:1；装饰用的 #b8860b 只有 3.20:1 */
.${MARK.NOTE_CLASS} { display: none; }
::selection { background: #ffe58f; }
`;

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const els = {
  open: $<HTMLButtonElement>("btnOpen"),
  export: $<HTMLButtonElement>("btnExport"),
  excerpt: $<HTMLButtonElement>("btnExcerpt"),
  prev: $<HTMLButtonElement>("btnPrev"),
  next: $<HTMLButtonElement>("btnNext"),
  title: $("bookTitle"),
  status: $("status"),
  toc: $<HTMLUListElement>("tocList"),
  notes: $<HTMLUListElement>("noteList"),
  noteCount: $("noteCount"),
  chapterLabel: $("chapterLabel"),
  shelf: $("shelfView"),
  shelfGrid: $<HTMLUListElement>("shelfGrid"),
  shelfEmpty: $("shelfEmpty"),
  searchInput: $<HTMLInputElement>("searchInput"),
  searchSwatches: $("searchSwatches"),
  searchClear: $<HTMLButtonElement>("btnSearchClear"),
  searchSummary: $("searchSummary"),
  searchResults: $<HTMLUListElement>("searchResults"),
  reader: $("readerView"),
  btnShelf: $<HTMLButtonElement>("btnShelf"),
  viewer: $<HTMLIFrameElement>("viewer"),
  empty: $("emptyHint"),
  markBar: $("markBar"),
  mark: $<HTMLButtonElement>("markBtn"),
  markSwatches: $("markSwatches"),
  noteSwatches: $("noteSwatches"),
  ask: $<HTMLButtonElement>("askBtn"),
  aiPanel: $("aiPanel"),
  aiQuote: $("aiQuote"),
  aiAnswer: $("aiAnswer"),
  aiQuestion: $<HTMLInputElement>("aiQuestion"),
  aiAccept: $<HTMLButtonElement>("btnAiAccept"),
  aiClose: $<HTMLButtonElement>("btnAiClose"),
  settings: $<HTMLDialogElement>("settingsOverlay"),
  btnSettings: $<HTMLButtonElement>("btnSettings"),
  aiProtocol: $<HTMLSelectElement>("aiProtocol"),
  aiBaseUrl: $<HTMLInputElement>("aiBaseUrl"),
  aiBaseUrlHint: $("aiBaseUrlHint"),
  aiAuthRow: $("aiAuthRow"),
  aiAuthStyle: $<HTMLSelectElement>("aiAuthStyle"),
  aiAuthHint: $("aiAuthHint"),
  aiApiKey: $<HTMLInputElement>("aiApiKey"),
  aiModel: $<HTMLInputElement>("aiModel"),
  aiModelHint: $("aiModelHint"),
  aiHint: $("aiSettingsHint"),
  aiKeyWarn: $("aiKeyWarn"),
  btnAiClear: $<HTMLButtonElement>("btnAiClear"),
  btnSettingsSave: $<HTMLButtonElement>("btnSettingsSave"),
  btnSettingsCancel: $<HTMLButtonElement>("btnSettingsCancel"),
  overlay: $<HTMLDialogElement>("noteOverlay"),
  quote: $("quotePreview"),
  input: $<HTMLTextAreaElement>("noteInput"),
  save: $<HTMLButtonElement>("btnSave"),
  cancel: $<HTMLButtonElement>("btnCancel"),
  toast: $("toast"),
};

let book: BookWire | null = null;
let chapterIndex = -1;
let annotations: AnnotationWire[] = [];
let bookRequestGeneration = 0;
let bookLoadGeneration = 0;
let navigationGeneration = 0;
let pickRequestGeneration = 0;
let exportInFlight = false;

interface ViewContext {
  book: BookWire;
  chapter: ChapterInfo;
  chapterIndex: number;
  generation: number;
  doc: Document;
  win: Window;
}

/** 书架分组（展示层状态，含展开与否） */
interface ShelfGroupView {
  primary: ShelfItemWire;
  others: ShelfItemWire[];
  expanded: boolean;
}
let shelfGroups: ShelfGroupView[] = [];
/** 打不开的书（原书文件缺失等），书架上要标出来而不是静默跳过 */
const brokenBookIds = new Set<string>();

let currentView: ViewContext | null = null;
const chapterWrites = new ChapterWriteTracker();
/**
 * 待确认的选区。mouseup 时捕获，等用户点浮动的「标记重点」按钮才真正落地。
 *
 * 存的是 TextPos（活的文本节点引用）而不是 Range，所以按钮点击时不需要再读一次
 * 实时选区——用户点按钮会把焦点移出 iframe，选区未必还在。
 */
let pending: {
  start: TextPos;
  end: TextPos;
  text: string;
  context: ViewContext;
} | null = null;

/** 正在编辑批注的既有高亮。点黄底高亮进入这个态 */
let editing: {
  groupId: string;
  text: string;
  context: ViewContext;
  /** 弹窗里当前选中的颜色。null = 这处高亮还没有显式颜色（按默认色显示） */
  color: HlColor | null;
} | null = null;

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

els.open.addEventListener("click", pickAndOpen);
els.export.addEventListener("click", exportCurrentBook);
els.searchInput.addEventListener("input", scheduleSearch);
els.searchClear.addEventListener("click", () => {
  els.searchInput.value = "";
  searchColors.clear();
  syncSearchSwatches();
  void runSearch();
  els.searchInput.focus();
});
els.excerpt.addEventListener("click", () => void exportExcerpt());
els.prev.addEventListener("click", () => goChapter(chapterIndex - 1));
els.next.addEventListener("click", () => goChapter(chapterIndex + 1));
els.cancel.addEventListener("click", closeDialog);
els.save.addEventListener("click", commitNoteEdit);
// ⚠ 必须包一层箭头函数。直接传 `commitNewHighlight` 的话，addEventListener
// 会把 MouseEvent 当成第一个参数递进去，落到 `color` 上——那是个真值，
// 于是每次点「标记重点」都会拼出一个用事件对象做色名的垃圾 class。
els.mark.addEventListener("click", () => void commitNewHighlight());
els.btnShelf.addEventListener("click", () => void backToShelf());
els.ask.addEventListener("click", () => void askAi());
els.aiAccept.addEventListener("click", () => void acceptAiAnswer());
els.aiClose.addEventListener("click", closeAiPanel);
els.aiQuestion.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const question = els.aiQuestion.value.trim();
  if (question !== "") void sendAiQuestion(question);
});
window.nt.onAiChunk(onAiChunk);
window.nt.onOpenSettings(() => void openSettings());
els.aiProtocol.addEventListener("change", syncBaseUrlHint);

els.btnSettings.addEventListener("click", () => void openSettings());
els.btnSettingsCancel.addEventListener("click", () => els.settings.close());
els.btnSettingsSave.addEventListener("click", () => void saveSettings());
els.btnAiClear.addEventListener("click", () => void clearSettings());
els.viewer.addEventListener("load", handleUnexpectedViewerLoad);
window.addEventListener("pagehide", flushReadingState);
window.addEventListener("beforeunload", flushReadingState);
window.addEventListener("resize", hideMarkButton);
// 父页面里的点击（目录、重点栏、顶栏）也收起按钮。**必须在模块顶层注册一次**——
// 挂在父文档上的监听器不会随书页文档一起销毁，按章绑定会一章累积一个。
document.addEventListener("mousedown", (e) => {
  if (!els.markBar.contains(e.target as Node)) hideMarkButton();
});
els.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void commitNoteEdit();
  // Esc 不再手动处理——原生 <dialog> 会发 cancel 事件，见下面那段。
  // 从前 Esc 绑在 textarea 上，Tab 到「保存」按钮后就失效了。
});

/**
 * 原生 Esc 与点遮罩关闭。
 *
 * `cancel` 事件由 Esc 触发；有草稿时先问一声，用户说不走就 preventDefault。
 */
els.overlay.addEventListener("cancel", (e) => {
  if (!confirmDiscardDraft()) {
    e.preventDefault();
    return;
  }
  closeDialog();
});

// 点 ::backdrop 关闭。事件目标是 dialog 本身时说明点在了内容区之外
els.overlay.addEventListener("click", (e) => {
  if (e.target !== els.overlay) return;
  if (!confirmDiscardDraft()) return;
  closeDialog();
});

void loadShelf();

/**
 * 打开书架。启动时落在这里，不再「自动恢复上次的书」。
 *
 * 旧的 `restoreLastBook` 取 `books[books.length - 1]`，而 `listShelf` 返回的是裸
 * `fs.readdir` 顺序（按 hex bookId 字典序）——**跟阅读顺序毫无关系**。书库里有两本
 * 同名书时，它永远恢复同一本，用户看到的是另一套标注，很容易误以为标注丢了。
 */
async function loadShelf(): Promise<void> {
  const requestGeneration = ++bookRequestGeneration;
  try {
    const items = await window.nt.listShelf();
    if (requestGeneration !== bookRequestGeneration) return;
    shelfGroups = groupShelfItems(items);
    renderShelf();
    // 从某条检索结果进书、再返回书架时，检索词还留在框里——重跑一次，
    // 否则用户看到的是「输入框有字，底下却是完整书架」这种自相矛盾的界面。
    // 顺带也保证删书之后结果里不再残留那本书的标注。
    if (searchQuery !== "") await runSearch();
  } catch (err) {
    if (requestGeneration !== bookRequestGeneration) return;
    // 从前这里是空 catch —— 书架读不出来时界面一片空白、毫无提示
    toast(`读取书架失败：${errorMessage(err)}`, true);
  }
}

/** 从书架进入一本书 */
async function openFromShelf(bookId: string): Promise<void> {
  const requestGeneration = ++bookRequestGeneration;
  setStatus("正在打开…");
  try {
    const opened = await window.nt.openBookById(bookId);
    if (requestGeneration !== bookRequestGeneration) return;
    await loadBook(opened);
  } catch (err) {
    if (requestGeneration !== bookRequestGeneration) return;
    // 打不开必须说出来：original.epub 被网盘同步吃掉时，从前是静默失败
    brokenBookIds.add(bookId);
    renderShelf();
    toast(`这本书打不开：${errorMessage(err)}`, true);
    setStatus("");
  }
}

/**
 * 回到书架。
 *
 * 走之前要做两件事，否则用户会以为「东西丢了」：
 *   1. flush 当前阅读位置（`goChapter` 有这一步，换书/回书架从前没有）
 *   2. 批注框里敲了一半的字，先问一声再丢
 */
async function backToShelf(): Promise<void> {
  if (!confirmDiscardDraft()) return;

  // 草稿保护从前只接在「返回书架」上，换书/切章都会静默丢弃写了一半的批注
  if (!confirmDiscardDraft()) return;
  const previousState = currentView ? snapshotReadingState(currentView) : null;
  closeDialog();
  invalidateReaderContext();
  if (previousState) await persistReadingState(previousState).catch(() => undefined);

  // 清掉「打不开」标记：从前这个 Set 永不清空，书一旦标记为坏就直到重启都点不动，
  // 哪怕原书文件已经放回来了也没用。回书架 = 给一次重试机会。
  brokenBookIds.clear();
  book = null;
  chapterIndex = -1;
  annotations = [];
  els.viewer.removeAttribute("src");
  renderNotes();
  renderToc();
  syncExportButton();
  setStatus("");
  showShelf();
  await loadShelf();
}

// ---------------------------------------------------------------------------
// AI 设置
// ---------------------------------------------------------------------------

/**
 * 打开设置页。
 *
 * ⚠ 主进程**从不回传 API key**——`AiSettingsViewWire` 里根本没有这个字段。
 * 所以密钥输入框永远是空的，留空即表示「不改动已保存的密钥」。
 */
/**
 * 按协议提示 Base URL 该怎么填。
 *
 * 两套协议的 URL 形态不一样，而填错的症状是一句含糊的 404「Base URL 或模型名
 * 不对」——OpenAI 兼容端点漏掉 `/v1` 是最常见的一种，光看报错根本猜不到。
 */
function syncBaseUrlHint(): void {
  const openai = els.aiProtocol.value === "openai";
  els.aiBaseUrl.placeholder = openai
    ? "https://api.deepseek.com/v1"
    : "https://api.anthropic.com";
  els.aiBaseUrlHint.textContent = openai
    ? "填到 /v1 为止——应用只在后面接 /chat/completions。本机推理填 http://localhost:11434/v1。"
    : "官方端点填 https://api.anthropic.com；中转站填它给的根地址，SDK 会自己接 /v1/messages。";
  // ⚠ 模型名是必填的，而灰色 placeholder 看着很像「已经填好了」——
  // 用户贴完 URL 和 key 就保存，然后被一句「模型名无效」挡回来。说清楚。
  els.aiModelHint.textContent = openai
    ? "必须填。用你的服务商给的模型名，例如 deepseek-chat、moonshot-v1-8k。"
    : "必须填。官方如 claude-opus-4-8；中转站请用它支持的模型名，不一定与官方同名。";

  // 认证方式只对 Anthropic 有意义——OpenAI 兼容那条路径写死就是 Bearer，
  // 显示出来会让用户以为自己能选，选了又不生效。
  els.aiAuthRow.classList.toggle("hidden", openai);
  els.aiAuthHint.textContent =
    "官方端点选 X-Api-Key；中转站多数要 Bearer。" +
    "判断方法：如果你的 CLI 里配的是 ANTHROPIC_AUTH_TOKEN，就选 Bearer；配的是 ANTHROPIC_API_KEY，就选 X-Api-Key。";
}

async function openSettings(): Promise<void> {
  let view: AiSettingsViewWire;
  try {
    view = await window.nt.aiGetSettings();
  } catch (err) {
    toast(`读取 AI 设置失败：${errorMessage(err)}`, true);
    return;
  }

  els.aiProtocol.value = view.protocol;
  els.aiAuthStyle.value = view.authStyle;
  syncBaseUrlHint();
  // 原样回填主进程存的那一份。⚠ 别拿 baseUrlHost 拼 `https://` + host——
  // 那会丢掉路径（`/v1`）和 scheme（本机 Ollama 的 http），用户保存一次
  // 配置就被写坏，且官方地址恰好没有路径，只有第三方端点会出问题。
  els.aiBaseUrl.value = view.baseUrl;
  els.aiModel.value = view.model;
  els.aiApiKey.value = "";
  els.aiHint.textContent = view.configured
    ? "已配置。密钥不会回显——留空表示保持不变。"
    : "填好后点保存。Base URL 必须是 https，或指向本机的 http（如 Ollama）。";

  // Linux 上缺 keyring 时 safeStorage 会回落到明文，如实告诉用户
  els.aiKeyWarn.classList.toggle("hidden", view.keyEncrypted);
  if (!view.keyEncrypted) {
    els.aiKeyWarn.textContent =
      "⚠ 当前系统没有可用的密钥环，API key 将以接近明文的方式存放。装一个 gnome-keyring / kwallet 后重开应用即可加密。";
  }

  if (!els.settings.open) els.settings.showModal();
}

async function saveSettings(): Promise<void> {
  const apiKey = els.aiApiKey.value.trim();
  if (apiKey === "") {
    // 留空 = 不改密钥。但主进程拿不到旧密钥就没法只改别的字段，
    // 所以这里明确要求重填，而不是悄悄保存一个空 key。
    toast("请填写 API key（出于安全，密钥不会回显，改设置时需要重填）", true);
    els.aiApiKey.focus();
    return;
  }

  try {
    const view = await window.nt.aiSaveSettings({
      protocol: els.aiProtocol.value === "openai" ? "openai" : "anthropic",
      baseUrl: els.aiBaseUrl.value.trim(),
      apiKey,
      model: els.aiModel.value.trim(),
      // 主进程会再校验一遍闭集；这里给个安全的兜底值，别把 select 的裸字符串直接送出去
      authStyle: els.aiAuthStyle.value === "bearer" ? "bearer" : "x-api-key",
    });
    els.settings.close();
    toast(`AI 已配置：${view.baseUrlHost} · ${view.model}`);
  } catch (err) {
    toast(`保存失败：${errorMessage(err)}`, true);
  }
}

async function clearSettings(): Promise<void> {
  if (!window.confirm("清除已保存的 AI 配置（含 API key）？")) return;
  try {
    await window.nt.aiClearSettings();
    els.settings.close();
    toast("AI 配置已清除");
  } catch (err) {
    toast(`清除失败：${errorMessage(err)}`, true);
  }
}

// ---------------------------------------------------------------------------
// AI 问答
// ---------------------------------------------------------------------------

/**
 * 当前这轮问答。
 *
 * 存着选区位置——「采纳」时要用它划重点。跟 `pending` 分开是因为浮动按钮那份
 * 会在点击后立刻清掉，而一轮问答可能持续几十秒。
 */
let aiSession: {
  requestId: string;
  quote: string;
  start: TextPos;
  end: TextPos;
  context: ViewContext;
  answer: string;
} | null = null;

function newRequestId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

/** 点「✨ 问 AI」：带着当前选区开一轮问答 */
async function askAi(): Promise<void> {
  const selection = pending;
  hideMarkButton();
  pending = null;
  if (!selection || !isCurrentView(selection.context)) return;

  aiSession = {
    requestId: "",
    quote: selection.text,
    start: selection.start,
    end: selection.end,
    context: selection.context,
    answer: "",
  };

  els.aiQuote.textContent = selection.text;
  els.aiQuestion.value = "";
  els.aiPanel.classList.remove("hidden");
  await sendAiQuestion("");
}

/** 发一次提问。首次传空串（= 解释这段），追问带上输入框内容 */
async function sendAiQuestion(question: string): Promise<void> {
  const session = aiSession;
  if (!session || !isCurrentView(session.context)) return;

  session.requestId = newRequestId(); // 新一轮，旧的回包按 id 丢弃
  session.answer = "";
  els.aiAnswer.textContent = "";
  els.aiAnswer.setAttribute("aria-busy", "true");
  els.aiAccept.disabled = true;

  try {
    await window.nt.aiAsk({
      requestId: session.requestId,
      bookId: session.context.book.id,
      chapterPath: session.context.chapter.path,
      quote: session.quote,
      question,
    });
  } catch (err) {
    els.aiAnswer.setAttribute("aria-busy", "false");
    els.aiAnswer.textContent = `出错了：${errorMessage(err)}`;
  }
}

/**
 * 流式回包。
 *
 * ⚠ 一律用 `textContent` 写入——回答是模型生成的，属于不可信内容。
 * 用 innerHTML 就等于把注入面直接送到手上。
 */
function onAiChunk(requestId: string, chunk: AiChunkWire): void {
  const session = aiSession;
  if (!session || session.requestId !== requestId) return; // 旧一轮的回包，丢弃

  if (chunk.type === "text") {
    session.answer += chunk.text;
    els.aiAnswer.textContent = session.answer;
    return;
  }

  els.aiAnswer.setAttribute("aria-busy", "false");
  if (chunk.type === "error") {
    els.aiAnswer.textContent = session.answer
      ? `${session.answer}

（中断：${chunk.message}）`
      : `出错了：${chunk.message}`;
    return;
  }
  els.aiAccept.disabled = session.answer.trim() === "";
}

/**
 * 采纳：把回答写成这段原文的批注。
 *
 * 走的全是现成链路——`applyHighlight` + `attachNote` + `persistChapter`。
 * `attachNote` 用 createTextNode 建节点，不存在 HTML 注入；批注是**新增内容**，
 * 而零篡改断言比较的是 body 纯文本，所以断言照常通过。
 */
async function acceptAiAnswer(): Promise<void> {
  const session = aiSession;
  if (!session || session.answer.trim() === "") return;
  if (!isCurrentView(session.context)) {
    toast("已经翻到别的章节了，这条回答没法落回原处", true);
    closeAiPanel();
    return;
  }

  const context = session.context;
  const doc = context.doc;
  if (chapterWrites.has(context.book.id, context.chapter.path)) {
    toast("这一章还在保存，请稍等片刻", true);
    return;
  }
  const body = doc.getElementsByTagName("body")[0] as unknown as Element | undefined;
  if (!body) return;

  const groupId = newId();
  try {
    applyHighlight(session.start, session.end, { groupId });
  } catch (err) {
    // OverlapError 现在只在「叠太多层」时抛（重叠本身已经支持），
    // 它的 message 已经说清楚了原因，原样透出去比换一句笼统的更有用
    toast(err instanceof OverlapError ? errorMessage(err) : `划线失败：${errorMessage(err)}`, true);
    return;
  }

  try {
    attachNote(body, groupId, session.answer.trim());
  } catch (err) {
    removeHighlight(body, groupId);
    toast(`写批注失败：${errorMessage(err)}`, true);
    return;
  }

  closeAiPanel();
  context.win.getSelection()?.removeAllRanges();
  await persistChapter(context, () => {
    detachNote(body, groupId);
    removeHighlight(body, groupId);
  });
}

function closeAiPanel(): void {
  window.nt.aiCancel();
  aiSession = null;
  els.aiPanel.classList.add("hidden");
  els.aiAnswer.textContent = "";
  els.aiAccept.disabled = true;
}

/**
 * 批注框里有没写完的内容时，先征得同意再丢弃。
 *
 * 判断依据是 `<dialog>` 的 `open` 属性——改用原生弹窗后，从前那句
 * `classList.contains("hidden")` 恒为 false，会把上一次的残留值当成草稿。
 */
function hasDraft(): boolean {
  return els.overlay.open && els.input.value.trim() !== "";
}

function confirmDiscardDraft(): boolean {
  if (!hasDraft()) return true;
  return window.confirm("批注还没保存，离开就会丢弃。确定要走吗？");
}

function showShelf(): void {
  els.shelf.classList.remove("hidden");
  els.reader.classList.add("hidden");
  els.btnShelf.classList.add("hidden");
  els.title.textContent = "我的书架";
}

function showReader(): void {
  els.shelf.classList.add("hidden");
  els.reader.classList.remove("hidden");
  els.btnShelf.classList.remove("hidden");
}

/** 同名书堆叠。判据与 core 的 groupShelf 一致，这里只做展示层分组 */
function groupShelfItems(items: readonly ShelfItemWire[]): ShelfGroupView[] {
  const sorted = [...items].sort((a, b) => {
    const ta = a.lastReadAt ? Date.parse(a.lastReadAt) : -1;
    const tb = b.lastReadAt ? Date.parse(b.lastReadAt) : -1;
    return ta !== tb ? tb - ta : a.title.localeCompare(b.title);
  });

  const groups: ShelfGroupView[] = [];
  for (const item of sorted) {
    const hit = groups.find((g) => sameBook(g.primary, item));
    if (hit) hit.others.push(item);
    else groups.push({ primary: item, others: [], expanded: false });
  }
  return groups;
}

function sameBook(a: ShelfItemWire, b: ShelfItemWire): boolean {
  if (a.contentHash && a.contentHash === b.contentHash) return true;
  const ratio = Math.min(a.textLength, b.textLength) / Math.max(a.textLength, b.textLength || 1);
  return ratio > 0.9 && a.title !== "" && a.title === b.title && a.creator !== "" && a.creator === b.creator;
}

function shelfProgressOf(item: ShelfItemWire): number {
  if (item.spineCount <= 0) return 0;
  const read = item.chapterIndex + Math.min(1, Math.max(0, item.scrollRatio));
  return Math.min(1, Math.max(0, read / item.spineCount));
}

// ---------------------------------------------------------------------------
// 全局检索（只搜标注，不搜正文——见 DESIGN.md §1 非目标）
// ---------------------------------------------------------------------------

const SEARCH_DEBOUNCE_MS = 250;

let searchQuery = "";
const searchColors = new Set<HlColor>();
/** 与 bookRequestGeneration 同样的用意：旧查询的回包不能覆盖新结果 */
let searchGeneration = 0;
let searchTimer: number | undefined;

const searchSwatchButtons = buildSwatches(els.searchSwatches, "toggle", (color) => {
  // 多选：同一个色再点一次就取消
  if (searchColors.has(color)) searchColors.delete(color);
  else searchColors.add(color);
  syncSearchSwatches();
  void runSearch();
});

function syncSearchSwatches(): void {
  for (const [color, button] of searchSwatchButtons) {
    const on = searchColors.has(color);
    button.setAttribute("aria-pressed", String(on));
    button.classList.toggle("is-on", on);
  }
}

/** 输入防抖。连续敲键不该每个字符都去读一遍全部 index.json */
function scheduleSearch(): void {
  if (searchTimer !== undefined) window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => void runSearch(), SEARCH_DEBOUNCE_MS);
}

async function runSearch(): Promise<void> {
  searchQuery = els.searchInput.value.trim();
  els.searchClear.classList.toggle("hidden", searchQuery === "" && searchColors.size === 0);

  // 查询为空 → 回到正常书架。颜色筛选单独存在时也不检索：
  // 「只按颜色列出全部重点」是另一个功能，别悄悄替用户决定
  if (searchQuery === "") {
    showShelfGrid();
    return;
  }

  const generation = ++searchGeneration;
  try {
    const result = await window.nt.searchAnnotations({
      query: searchQuery,
      colors: [...searchColors],
    });
    if (generation !== searchGeneration) return; // 旧查询的回包，丢弃
    renderSearchResults(result);
  } catch (err) {
    if (generation !== searchGeneration) return;
    toast(`检索失败：${errorMessage(err)}`, true);
  }
}

function showShelfGrid(): void {
  els.searchResults.classList.add("hidden");
  els.searchSummary.classList.add("hidden");
  els.shelfGrid.classList.remove("hidden");
  els.shelfEmpty.classList.toggle("hidden", shelfGroups.length > 0);
}

function renderSearchResults(result: SearchAnnotationsResultWire): void {
  els.shelfGrid.classList.add("hidden");
  els.shelfEmpty.classList.add("hidden");
  els.searchResults.classList.remove("hidden");
  els.searchSummary.classList.remove("hidden");
  els.searchResults.replaceChildren();

  if (result.total === 0) {
    els.searchSummary.textContent = `没有找到包含「${searchQuery}」的重点`;
    return;
  }

  // ⚠ 截断要如实说出来。只显示前 N 条却不吭声，用户会以为「就这么多」
  els.searchSummary.textContent = result.truncated
    ? `显示前 ${result.hits.length} 条，共 ${result.total} 条`
    : `找到 ${result.total} 条`;

  for (const hit of result.hits) {
    els.searchResults.appendChild(searchResultItem(hit));
  }
}

function searchResultItem(hit: AnnotationHitWire): HTMLLIElement {
  const li = document.createElement("li");
  li.className = "search-item";

  const quote = quoteTextOf(hit.annotation);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "as-control search-hit";
  const paint = HL_PALETTE[colorOf(hit.annotation)];
  button.setAttribute(
    "aria-label",
    `${paint.label}重点，出自《${hit.bookTitle}》：${quote.slice(0, 40)}`,
  );

  const chip = document.createElement("span");
  chip.className = "note-color";
  chip.style.background = paint.marker;
  chip.style.borderColor = paint.border;
  chip.setAttribute("aria-hidden", "true");
  button.appendChild(chip);

  const source = document.createElement("div");
  source.className = "search-source";
  source.textContent = `《${hit.bookTitle}》${hit.bookCreator ? ` · ${hit.bookCreator}` : ""}`;
  button.appendChild(source);

  const quoteEl = document.createElement("div");
  quoteEl.className = "search-quote";
  markMatch(quoteEl, quote, hit.field === "quote" ? searchQuery : "");
  button.appendChild(quoteEl);

  if (hit.annotation.body?.value) {
    const note = document.createElement("div");
    note.className = "search-note";
    markMatch(note, `✎ ${hit.annotation.body.value}`, hit.field === "note" ? searchQuery : "");
    button.appendChild(note);
  }

  button.addEventListener("click", () => void openHit(hit));
  li.appendChild(button);
  return li;
}

/**
 * 把命中的那一段套上底纹。
 *
 * ⚠ 全程 `createTextNode` 拼 DOM，**绝不碰 innerHTML**——needle 直接来自用户
 * 输入的检索框，走 innerHTML 就是一条现成的注入通道。与回答、批注同一条口径。
 */
function markMatch(host: HTMLElement, text: string, needle: string): void {
  host.replaceChildren();
  // 与主进程的检索口径保持一致：NFKC（折叠全角半角），不是 NFC
  const key = needle.trim().normalize("NFKC").toLocaleLowerCase();
  const hay = text.normalize("NFKC").toLocaleLowerCase();

  // ⚠ 归一化和小写化在个别字符上会改变长度（'ﬁ' → 'fi'、'İ' → 'i̇'），那时下标
  // 不再与原串对齐。宁可不高亮，也不能把底纹标在错的位置上。
  if (key === "" || hay.length !== text.length) {
    host.appendChild(document.createTextNode(text));
    return;
  }

  let from = 0;
  for (;;) {
    const at = hay.indexOf(key, from);
    if (at < 0) break;
    if (at > from) host.appendChild(document.createTextNode(text.slice(from, at)));
    const em = document.createElement("mark");
    em.textContent = text.slice(at, at + key.length);
    host.appendChild(em);
    from = at + key.length;
  }
  if (from < text.length) host.appendChild(document.createTextNode(text.slice(from)));
}

function quoteTextOf(a: AnnotationWire): string {
  return a.target.selector.find((s) => s.type === "TextQuoteSelector")?.exact ?? "";
}

/** 点检索结果：打开那本书，再滚到那处高亮 */
async function openHit(hit: AnnotationHitWire): Promise<void> {
  await openFromShelf(hit.bookId);
  // openFromShelf 打不开时自己弹了 toast，这里只要确认真的换过去了
  if (book?.id !== hit.bookId) return;
  await jumpTo(hit.annotation);
}

function renderShelf(): void {
  els.shelfGrid.replaceChildren();
  const total = shelfGroups.length;
  // ⚠ 检索结果占屏时不能同时弹「书架还是空的」。空书库 + 有检索词的组合下
  // 两块会一起冒出来，看着像界面坏了
  els.shelfEmpty.classList.toggle("hidden", total > 0 || searchQuery !== "");

  for (const group of shelfGroups) {
    els.shelfGrid.appendChild(shelfCard(group));
  }
}

/**
 * 从书架删掉一本书。
 *
 * 破坏性且不可逆——删的不只是书，还有 workspace 里烧在 XHTML 上的全部高亮与
 * 批注。所以确认框必须**把代价说清楚**：书名 + 标注条数，而不是一句干巴巴的
 * 「确定删除吗」。这与 `deleteAnnotation` 的取舍一致。
 */
async function deleteFromShelf(item: ShelfItemWire): Promise<void> {
  const cost = item.annotationCount > 0
    ? `这本书的 ${item.annotationCount} 处标注会一并永久删除，无法恢复。`
    : "这本书还没有标注。";
  if (!window.confirm(`确定删除《${item.title}》吗？\n\n${cost}`)) return;

  try {
    const removed = await window.nt.deleteBook(item.id);
    if (!removed) toast("这本书已经不在书库里了", true);
  } catch (err) {
    toast(`删除失败：${errorMessage(err)}`, true);
    return;
  }

  // 主进程已经把它从 opened 里摘了，渲染侧的缓存也得跟着清，
  // 否则下次「返回书架」还会拿着一本不存在的书去存阅读进度。
  if (book?.id === item.id) {
    book = null;
    chapterIndex = -1;
    annotations = [];
    invalidateReaderContext();
    els.viewer.removeAttribute("src");
    renderNotes();
    renderToc();
    syncExportButton();
  }
  brokenBookIds.delete(item.id);
  await loadShelf();
}

/** 书架卡片右上角的删除按钮。版本行也用它 */
function deleteButton(item: ShelfItemWire, className: string): HTMLButtonElement {
  const del = document.createElement("button");
  del.type = "button";
  del.className = className;
  del.textContent = "✕︎";
  del.title = `删除《${item.title}》`;
  // 只有一个 ✕ 的话，屏幕阅读器读不出删的是哪本书
  del.setAttribute("aria-label", `删除《${item.title}》`);
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    void deleteFromShelf(item);
  });
  return del;
}

/**
 * 书架卡片。
 *
 * 卡片主体是**真 `<button>`** 而不是带 click 的 `<li>`——后者 Tab 完全跳过，
 * 也就是说「从书架打开一本书」这个启动后的第一个动作，键盘根本走不通。
 * 用真按钮一次性拿到 Tab、Enter/Space、焦点环和 a11y 角色，不必手写
 * role + tabindex + 键盘处理。徽章与版本行同理，且**不能嵌套在主按钮里**
 * （HTML 不允许 button 套 button），所以并列放在 li 下。
 */
function shelfCard(group: ShelfGroupView): HTMLLIElement {
  const item = group.primary;
  const li = document.createElement("li");
  li.className = "shelf-card";
  const broken = brokenBookIds.has(item.id);
  if (broken) li.classList.add("broken");

  const progress = shelfProgressOf(item);
  const main = document.createElement("button");
  main.type = "button";
  main.className = "card-main";
  main.disabled = broken;
  // 屏幕阅读器一句话拿到全部信息，不必逐块拼
  main.setAttribute(
    "aria-label",
    `${item.title}，${item.creator || "未署名"}，${progressLabel(item, progress)}，${
      item.annotationCount > 0 ? `${item.annotationCount} 处标注` : "还没标注"
    }，${lastReadLabel(item.lastReadAt)}`,
  );

  const title = document.createElement("div");
  title.className = "shelf-title";
  title.textContent = item.title;
  title.title = item.title; // 截断成两行时鼠标悬停可看全
  main.appendChild(title);

  const creator = document.createElement("div");
  creator.className = "shelf-creator";
  creator.textContent = item.creator || "（未署名）";
  main.appendChild(creator);

  const bar = document.createElement("div");
  bar.className = "shelf-bar";
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  bar.setAttribute("aria-valuenow", String(Math.round(progress * 100)));
  const fill = document.createElement("i");
  fill.style.width = `${Math.round(progress * 100)}%`;
  bar.appendChild(fill);
  main.appendChild(bar);

  const meta = document.createElement("div");
  meta.className = "shelf-meta";
  // 同时给百分比和「第几节」——179 个 spine 里混着封面/版权页，
  // 单看百分比会显得比实际精确
  meta.appendChild(metaSpan(progressLabel(item, progress), true));
  meta.appendChild(metaSpan(item.annotationCount > 0 ? `${item.annotationCount} 处标注` : "还没标注"));
  meta.appendChild(metaSpan(lastReadLabel(item.lastReadAt)));
  main.appendChild(meta);

  if (!broken) main.addEventListener("click", () => void openFromShelf(item.id));
  li.appendChild(main);
  // HTML 不允许 button 套 button，所以删除按钮与卡片主体**并列**放在 li 下、
  // 绝对定位到右上角——与右栏 `.notes .del` 完全同一套做法
  li.appendChild(deleteButton(item, "shelf-del"));

  if (broken) {
    const warn = document.createElement("div");
    warn.className = "shelf-badge warn static";
    warn.textContent = "⚠ 打不开——原书文件可能被移走了";
    li.appendChild(warn);
  }

  if (group.others.length > 0) {
    const badge = document.createElement("button");
    badge.type = "button";
    badge.className = "shelf-badge warn";
    badge.textContent = `⚠ 另有 ${group.others.length} 个版本`;
    badge.setAttribute("aria-expanded", String(group.expanded));
    badge.addEventListener("click", () => {
      group.expanded = !group.expanded;
      renderShelf();
    });
    li.appendChild(badge);

    const list = document.createElement("ul");
    list.className = "shelf-versions";
    if (!group.expanded) list.classList.add("hidden");
    for (const other of group.others) {
      const row = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "as-control";
      btn.textContent = `${progressLabel(other, shelfProgressOf(other))} · ${other.annotationCount} 处标注 · ${lastReadLabel(other.lastReadAt)}`;
      btn.setAttribute("aria-label", `打开另一个版本：${btn.textContent}`);
      btn.addEventListener("click", () => void openFromShelf(other.id));
      row.appendChild(btn);
      row.appendChild(deleteButton(other, "version-del"));
      list.appendChild(row);
    }
    li.appendChild(list);
  }

  return li;
}

function metaSpan(text: string, strong = false): HTMLSpanElement {
  const span = document.createElement("span");
  if (strong) span.className = "strong";
  span.textContent = text;
  return span;
}

function progressLabel(item: ShelfItemWire, progress: number): string {
  if (item.spineCount <= 0) return "进度未知";
  if (progress <= 0) return "未读";
  return `${Math.round(progress * 100)}% · 第 ${item.chapterIndex + 1} / ${item.spineCount} 节`;
}

function lastReadLabel(iso: string | null): string {
  if (!iso) return "从未打开";
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "从未打开";
  const days = Math.floor((Date.now() - then) / 86_400_000);
  if (days <= 0) return "今天读过";
  if (days === 1) return "昨天读过";
  if (days < 30) return `${days} 天前`;
  return new Date(then).toLocaleDateString();
}

async function pickAndOpen(): Promise<void> {
  const pickGeneration = ++pickRequestGeneration;
  let requestGeneration: number | null = null;
  try {
    const picked = await window.nt.pickAndOpenBook();
    if (pickGeneration !== pickRequestGeneration) return;
    if (!picked) return;
    // 只有真的选了书，才取代启动恢复或上一笔开书请求；取消对话框不应留下空白页。
    requestGeneration = ++bookRequestGeneration;
    setStatus("正在导入…");
    await loadBook(picked);
  } catch (err) {
    // 旧的选择请求即使迟到失败，也不能清掉后来已经打开的新书状态。
    if (pickGeneration !== pickRequestGeneration) return;
    if (requestGeneration !== null && requestGeneration !== bookRequestGeneration) return;
    toast(`打开失败：${(err as Error).message}`, true);
    setStatus("");
  }
}

async function exportCurrentBook(): Promise<void> {
  const targetBook = book;
  if (!targetBook || exportInFlight) return;

  const previousStatus = els.status.textContent ?? "";
  exportInFlight = true;
  syncExportButton();
  setStatus("正在导出…");

  try {
    const result = await window.nt.exportBook(targetBook.id);
    if (book !== targetBook) return;
    if (!result) {
      setStatus(previousStatus);
      return;
    }

    setStatus(`已导出 · ${result.annotationCount} 处重点`);
    if (result.warnings.length > 0) {
      toast(
        `导出完成，共 ${result.annotationCount} 处重点；有 ${result.warnings.length} 条警告：\n${result.warnings.join("\n")}`,
        true,
      );
    } else {
      toast(`已导出 EPUB · ${result.annotationCount} 处重点`);
    }
  } catch (err) {
    if (book === targetBook) {
      setStatus(previousStatus);
      toast(`导出失败：${errorMessage(err)}`, true);
    }
  } finally {
    exportInFlight = false;
    syncExportButton();
  }
}

function syncExportButton(): void {
  els.export.disabled = !book || exportInFlight;
  els.export.textContent = exportInFlight ? "导出中…" : "导出 EPUB…";
  // 两个导出共用一个 in-flight 闸：同时跑两份导出没有意义，
  // 而且它们会争同一本书的 mutex，只会让用户干等
  els.excerpt.disabled = !book || exportInFlight;
  els.excerpt.textContent = exportInFlight ? "导出中…" : "导出摘录本…";
}

/**
 * 导出摘录本：只有重点，按章分页。
 *
 * 与 `exportCurrentBook` 共用 `exportInFlight` 闸和状态回滚方式；差别只在
 * 调哪个 IPC、以及提示语里多一个「几章」。
 */
async function exportExcerpt(): Promise<void> {
  const targetBook = book;
  if (!targetBook || exportInFlight) return;

  const previousStatus = els.status.textContent ?? "";
  exportInFlight = true;
  syncExportButton();
  setStatus("正在导出摘录本…");

  try {
    const result = await window.nt.exportExcerpt(targetBook.id);
    if (book !== targetBook) return;
    if (!result) {
      setStatus(previousStatus); // 用户取消了 Save Dialog，什么都没发生
      return;
    }

    const summary = `${result.chapterCount} 章 · ${result.annotationCount} 处重点`;
    setStatus(`已导出摘录本 · ${summary}`);
    if (result.warnings.length > 0) {
      toast(
        `摘录本已导出（${summary}）；有 ${result.warnings.length} 条警告：\n${result.warnings.join("\n")}`,
        true,
      );
    } else {
      toast(`已导出摘录本 · ${summary}`);
    }
  } catch (err) {
    // 「这本书还没有重点」也走这里——它是主进程的正当拒绝，不是故障
    if (book === targetBook) setStatus(previousStatus);
    toast(`导出摘录本失败：${errorMessage(err)}`, true);
  } finally {
    exportInFlight = false;
    if (book === targetBook) syncExportButton();
  }
}

async function loadBook(b: BookWire): Promise<void> {
  // 换书前先 flush 前一本的阅读位置——goChapter 一直有这一步，换书从前没有，
  // 结果前一本最后 <400ms 的滚动位置会静默丢失。
  const previousState = currentView ? snapshotReadingState(currentView) : null;
  closeDialog();
  invalidateReaderContext();
  if (previousState) await persistReadingState(previousState).catch(() => undefined);
  showReader();
  const loadGeneration = ++bookLoadGeneration;
  book = b;
  syncExportButton();
  chapterIndex = -1;
  annotations = [];
  const initialNavigationGeneration = navigationGeneration;
  els.title.textContent = `${b.title}${b.creator ? ` · ${b.creator}` : ""}`;
  els.empty.classList.add("hidden");
  // 索引重建的告警必须说出来：某章 XHTML 解析失败时，那一章的标注会从侧栏、
  // 计数和导出里一起消失，从前这个 warning 被主进程直接丢弃了。
  if (b.warnings.length > 0) {
    toast(`这本书有 ${b.warnings.length} 处标注没能恢复：\n${b.warnings.join("\n")}`, true);
  }
  renderToc();
  renderNotes();

  const loadedAnnotations = await window.nt.listAnnotations(b.id);
  if (!isCurrentBookLoad(b, loadGeneration)) return;
  annotations = loadedAnnotations;
  renderToc();
  renderNotes();

  const state = await window.nt.loadState(b.id);
  if (!isCurrentBookLoad(b, loadGeneration)) return;
  if (navigationGeneration === initialNavigationGeneration) {
    const view = await goChapter(state?.chapterIndex ?? 0, state?.scrollRatio ?? 0);
    if (!view || !isCurrentBookLoad(b, loadGeneration)) return;
  }

  setStatus(b.reused ? `EPUB ${b.epubVersion} · 继续上次阅读` : `EPUB ${b.epubVersion} · 新导入`);
}

function isCurrentBookLoad(targetBook: BookWire, generation: number): boolean {
  return book === targetBook && bookLoadGeneration === generation;
}

// ---------------------------------------------------------------------------
// 章节
// ---------------------------------------------------------------------------

async function goChapter(
  index: number,
  scrollRatio = 0,
  fragment = "",
): Promise<ViewContext | null> {
  const targetBook = book;
  if (!targetBook) return null;
  const ch = targetBook.chapters[index];
  if (!ch) return null;

  if (!confirmDiscardDraft()) return null;
  const previousState = snapshotReadingState(currentView);
  closeDialog();
  const generation = invalidateReaderContext();
  if (previousState) void persistReadingState(previousState);

  chapterIndex = index;
  els.chapterLabel.textContent = `${index + 1} / ${targetBook.chapters.length}　${ch.label}`;
  els.prev.disabled = index <= 0;
  els.next.disabled = index >= targetBook.chapters.length - 1;
  highlightTocActive();

  await chapterWrites.wait(targetBook.id, ch.path);
  if (book !== targetBook || navigationGeneration !== generation) return null;

  const targetUrl = chapterUrl(targetBook.id, ch.path);
  const doc = await loadViewerDocument(targetUrl, generation);
  const win = els.viewer.contentWindow;
  const stale =
    book !== targetBook || navigationGeneration !== generation || chapterIndex !== index;
  if (!doc || !win) {
    // 从前这里直接 return null：加载失败**完全静默**，屏幕上留着上一章，
    // 用户以为点了没反应。作废的旧请求不该报错，只有当前这次失败才提示。
    if (!stale) {
      toast(`这一节打不开：${ch.label}`, true);
      setStatus("");
    }
    return null;
  }
  if (stale) return null;

  const context: ViewContext = {
    book: targetBook,
    chapter: ch,
    chapterIndex: index,
    generation,
    doc,
    win,
  };
  currentView = context;
  injectStyle(doc);
  decorateAll(doc); // 代码块显示层装饰，写盘前会卸掉
  bindSelection(context);
  bindHighlightClicks(context);
  bindDocumentLinks(context);

  if (fragment) {
    scrollToFragment(doc, fragment);
  } else if (scrollRatio > 0) {
    win.scrollTo(0, scrollRatio * (doc.documentElement.scrollHeight - win.innerHeight));
  }
  bindScrollPersist(context);
  void persistReadingState(snapshotReadingState(context));
  return context;
}

function chapterUrl(bookId: string, chapterPath: string): string {
  const encodedPath = chapterPath.split("/").map(encodeURIComponent).join("/");
  return `nt://local/book/${bookId}/${encodedPath}`;
}

let cancelPendingLoad: (() => void) | null = null;

function loadViewerDocument(targetUrl: string, generation: number): Promise<Document | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (doc: Document | null): void => {
      if (settled) return;
      settled = true;
      els.viewer.removeEventListener("load", onLoad);
      if (cancelPendingLoad === cancel) cancelPendingLoad = null;
      resolve(doc);
    };
    const cancel = (): void => finish(null);
    const onLoad = (): void => {
      if (navigationGeneration !== generation) {
        finish(null);
        return;
      }
      const doc = viewerDoc();
      if (!doc || !sameDocumentUrl(doc.URL, targetUrl)) return;
      finish(doc);
    };

    cancelPendingLoad = cancel;
    els.viewer.addEventListener("load", onLoad);
    els.viewer.src = targetUrl;
  });
}

function sameDocumentUrl(actual: string, expected: string): boolean {
  try {
    const a = new URL(actual);
    const b = new URL(expected);
    a.hash = "";
    b.hash = "";
    return a.href === b.href;
  } catch {
    return false;
  }
}

function viewerDoc(): Document | null {
  try {
    return els.viewer.contentDocument;
  } catch {
    return null; // 同源出问题时不该整个应用崩掉
  }
}

/**
 * 注入阅读样式。
 *
 * 用 XHTML 命名空间建 style 元素——书页是 XML 文档，createElement 建出来的标签
 * 不在正确命名空间里，样式不生效。
 *
 * ## 幂等守卫按所有权标记，不按 id
 *
 * 旧版本用 `getElementById("nt-reader-style")` 判重。而旧版注入时还没有所有权标记，
 * 那段 CSS 被保存进了工作副本；此后这个守卫每次都命中它、直接早退，**新样式永远
 * 进不来**，该章节永久卡在远古 CSS 上。改成按标记判定，与序列化侧同口径。
 */
function injectStyle(doc: Document): void {
  healLeakedReaderStyles(doc);

  for (const el of Array.from(doc.getElementsByTagName("style")) as unknown as Element[]) {
    if (el.getAttribute(READER_STYLE_MARKER) === READER_STYLE_MARKER_VALUE) return;
  }

  const style = doc.createElementNS(XHTML_NS, "style");
  style.setAttribute("id", READER_STYLE_ID);
  style.setAttribute(READER_STYLE_MARKER, READER_STYLE_MARKER_VALUE);
  style.setAttribute("type", "text/css");
  style.appendChild(doc.createTextNode(READER_CSS));
  (doc.head ?? doc.documentElement).appendChild(style);
}

/**
 * 清除历史泄漏的阅读器样式，让这一章自愈。
 *
 * 只清「有我们的 id、却没有我们的所有权标记、且内容带 app 私有选择器」的元素——
 * 三个条件缺一不可，出版商自带的同名 style 不会被误伤。
 *
 * 删的是 `<head>` 里的元素，正文零篡改断言只比较 `<body>` 纯文本，因此这个动作
 * 对断言与内容指纹都是 no-op；下次保存该章时会自然落盘为干净版本。
 */
function healLeakedReaderStyles(doc: Document): number {
  let removed = 0;
  for (const el of Array.from(doc.getElementsByTagName("style")) as unknown as Element[]) {
    if (el.getAttribute(READER_STYLE_MARKER) === READER_STYLE_MARKER_VALUE) continue;
    if (el.getAttribute("id") !== READER_STYLE_ID) continue;
    if (!looksLikeLeakedReaderCss(el.textContent ?? "")) continue;
    el.parentNode?.removeChild(el);
    removed++;
  }
  return removed;
}

let scrollTimer: number | undefined;
let removeScrollListener: (() => void) | null = null;

function bindScrollPersist(context: ViewContext): void {
  clearScrollPersist();
  const onScroll = (): void => {
    if (!isCurrentView(context)) return;
    publishReadingState(snapshotReadingState(context));
    window.clearTimeout(scrollTimer);
    scrollTimer = window.setTimeout(() => {
      scrollTimer = undefined;
      if (!isCurrentView(context)) return;
      void persistReadingState(snapshotReadingState(context));
    }, 400);
  };
  context.win.addEventListener("scroll", onScroll);
  removeScrollListener = () => context.win.removeEventListener("scroll", onScroll);
}

interface ReadingStateSnapshot {
  bookId: string;
  chapterIndex: number;
  scrollRatio: number;
}

function snapshotReadingState(context: ViewContext | null): ReadingStateSnapshot | null {
  if (!context || !isCurrentView(context)) return null;
  const max = context.doc.documentElement.scrollHeight - context.win.innerHeight;
  return {
    bookId: context.book.id,
    chapterIndex: context.chapterIndex,
    scrollRatio: max > 0 ? Math.min(1, Math.max(0, context.win.scrollY / max)) : 0,
  };
}

async function persistReadingState(snapshot: ReadingStateSnapshot | null): Promise<void> {
  if (!snapshot) return;
  publishReadingState(snapshot);
  await window.nt
    .saveState(snapshot.bookId, snapshot.chapterIndex, snapshot.scrollRatio)
    .catch(() => {});
}

function publishReadingState(snapshot: ReadingStateSnapshot | null): void {
  if (!snapshot) return;
  window.nt.snapshotState(snapshot.bookId, snapshot.chapterIndex, snapshot.scrollRatio);
}

function flushReadingState(): void {
  window.clearTimeout(scrollTimer);
  scrollTimer = undefined;
  void persistReadingState(snapshotReadingState(currentView));
}

function clearScrollPersist(): void {
  window.clearTimeout(scrollTimer);
  scrollTimer = undefined;
  removeScrollListener?.();
  removeScrollListener = null;
}

function invalidateReaderContext(): number {
  navigationGeneration += 1;
  cancelPendingLoad?.();
  cancelPendingLoad = null;
  clearScrollPersist();
  // 阅读视图作废时浮动按钮与待办选区一起作废：切章、跳转、换书都走这里
  hideMarkButton();
  pending = null;
  // 回答绑在某一章的选区上，切章/换书后就没有落点了
  if (aiSession) closeAiPanel();
  currentView = null;
  return navigationGeneration;
}

function isCurrentView(context: ViewContext): boolean {
  return (
    currentView === context &&
    navigationGeneration === context.generation &&
    book === context.book &&
    chapterIndex === context.chapterIndex &&
    viewerDoc() === context.doc
  );
}

// ---------------------------------------------------------------------------
// 选区 → 高亮
// ---------------------------------------------------------------------------

/**
 * 选区捕获。
 *
 * 选中**不再**直接弹批注框——用鼠标选中来辅助阅读的人会被弹窗打断。改为在选区
 * 旁边浮出「标记重点」按钮，点了才落地，且默认只划重点、不写批注。
 * 想加批注就点那段黄底高亮（见 {@link bindHighlightClicks}）。
 */
/** 会产生/扩展选区的按键。只对这些键做处理，不用 selectionchange——那个会高频触发 */
const SELECTION_KEYS = new Set([
  "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
  "Home", "End", "PageUp", "PageDown", "a", "A",
]);

function bindSelection(context: ViewContext): void {
  context.doc.addEventListener("mouseup", () => captureSelection(context));

  // 键盘选区（Shift + 方向键 / Home / End）不触发 mouseup，
  // 从前完全没有键盘划重点的路径。只在选区键上做，不用 selectionchange——那个会高频触发。
  context.doc.addEventListener("keyup", (e) => {
    const key = (e as KeyboardEvent).key;
    if (!SELECTION_KEYS.has(key)) return;
    captureSelection(context);
  });

  // 书页里一按下就先收起按钮：用户开始新的一次拖选了
  context.doc.addEventListener("mousedown", hideMarkButton);
  context.doc.addEventListener("scroll", hideMarkButton, true);
  context.doc.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Escape") {
      hideMarkButton();
      pending = null;
    }
  });
}

/**
 * 捕获当前选区并浮出「标记重点」按钮。鼠标与键盘共用这一份。
 */
function captureSelection(context: ViewContext): void {
  if (!isCurrentView(context)) return;
  if (chapterWrites.has(context.book.id, context.chapter.path)) {
    toast("这一章还在保存，等一下再继续划重点哦");
    return;
  }
  const sel = context.win.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    hideMarkButton();
    return;
  }

  const range = sel.getRangeAt(0);
  const text = range.toString();
  if (text.trim() === "") {
    hideMarkButton();
    return;
  }

  const start = boundaryToTextPos(range.startContainer, range.startOffset, true);
  const end = boundaryToTextPos(range.endContainer, range.endOffset, false);
  if (!start || !end) {
    hideMarkButton();
    toast("这段选区没法定位，换个划法试试", true);
    return;
  }

  pending = { start, end, text, context };
  showMarkButton(range);
}

/**
 * 把按钮浮到选区旁边。
 *
 * 坐标换算：`range.getClientRects()` 给的是 **iframe 视口**内坐标（已扣掉 iframe
 * 自身滚动），加上 iframe 元素在父页里的位置即可。取**最后一个** rect 而不是
 * `getBoundingClientRect()`——跨行选区的联合盒是整列宽，按钮会落在毫无意义的地方。
 *
 * 位置用逐属性 CSSOM 写入。app 页 CSP 的 `style-src` 没有 `'unsafe-inline'`，
 * `setAttribute("style", …)` 会被静默拦掉；逐属性写入不受该指令管辖（已实测）。
 */
function showMarkButton(range: Range): void {
  const rects = range.getClientRects();
  const rect = rects.length > 0 ? rects[rects.length - 1]! : range.getBoundingClientRect();
  const frame = els.viewer.getBoundingClientRect();
  const host = els.markBar.parentElement?.getBoundingClientRect();
  if (!host) return;

  els.markBar.classList.remove("hidden"); // 先显形才量得到尺寸
  const size = els.markBar.getBoundingClientRect();

  // 相对定位容器内的坐标
  const centerX = frame.left + rect.left + rect.width / 2 - host.left - size.width / 2;
  const above = frame.top + rect.top - host.top - size.height - 8;
  const below = frame.top + rect.bottom - host.top + 8;

  const maxX = host.width - size.width - 4;
  els.markBar.style.left = `${Math.max(4, Math.min(centerX, Math.max(4, maxX)))}px`;
  els.markBar.style.top = `${above >= 4 ? above : below}px`;
}

function hideMarkButton(): void {
  els.markBar.classList.add("hidden");
}

/**
 * 书页自身没有脚本权限，所有链接都由可信父页解释。
 * 跨章链接走 goChapter，HTTPS 外链经 Main 再校验后交给系统浏览器。
 */
function bindDocumentLinks(context: ViewContext): void {
  context.doc.addEventListener("click", (event) => {
    if (!isCurrentView(context) || event.defaultPrevented) return;
    const mouse = event as MouseEvent;
    if (mouse.button !== 0) return;

    const anchor = (event.target as Element | null)?.closest?.("a, area");
    const href = anchor?.getAttribute("href");
    if (href === null || href === undefined) return;

    let target: URL;
    try {
      target = new URL(href, context.doc.URL);
    } catch {
      event.preventDefault();
      return;
    }

    if (target.protocol === "https:") {
      event.preventDefault();
      void window.nt
        .openExternal(target.href)
        .catch((err: unknown) => toast(`外链打开失败：${errorMessage(err)}`, true));
      return;
    }

    const location = parseBookResourceUrl(target.href);
    if (!location || location.bookId !== context.book.id) {
      event.preventDefault();
      if (target.protocol === "http:") toast("为保护隐私，只允许打开 HTTPS 外链", true);
      return;
    }

    const targetIndex = context.book.chapters.findIndex(
      (chapter) => normalizePackagePath(chapter.path) === location.resourcePath,
    );
    event.preventDefault();
    if (targetIndex < 0) return;

    if (targetIndex === context.chapterIndex) {
      if (target.hash) scrollToFragment(context.doc, target.hash);
      return;
    }
    void goChapter(targetIndex, 0, target.hash);
  });
}

/**
 * Meta refresh、publisher navigation 或漏网的链接可能让 iframe 自己换 Document。
 * 预期的 goChapter load 期间 currentView 已被清空；只有已有 view 被原生替换时
 * 才会进这里，再交回 goChapter 重建 generation、装饰与所有 listener。
 */
function handleUnexpectedViewerLoad(): void {
  const previous = currentView;
  const loaded = viewerDoc();
  if (!previous || !loaded || loaded === previous.doc) return;

  let targetIndex = previous.chapterIndex;
  let fragment = "";
  try {
    const url = new URL(loaded.URL);
    const location = parseBookResourceUrl(url.href);
    if (location?.bookId === previous.book.id) {
      const found = previous.book.chapters.findIndex(
        (chapter) => normalizePackagePath(chapter.path) === location.resourcePath,
      );
      if (found >= 0) targetIndex = found;
      fragment = url.hash;
    }
  } catch {
    // Main 已拒绝白名单外导航；退回之前的章节即可。
  }
  void goChapter(targetIndex, 0, fragment);
}

function scrollToFragment(doc: Document, fragment: string): void {
  const encoded = fragment.startsWith("#") ? fragment.slice(1) : fragment;
  if (!encoded) return;
  let id = encoded;
  try {
    id = decodeURIComponent(encoded);
  } catch {
    // 非法 percent encoding：按原样找，找不到就静默忽略。
  }

  // 批注引用符 ✎ 指向 #note-<gid>，而批注本体 .nt-note 是 display:none——
  // 对 display:none 的元素 scrollIntoView 毫无效果，点了/回车了什么都不发生。
  // 改为把右栏对应的重点条目滚进视野，那才是批注真正可见的地方。
  if (id.startsWith("note-")) {
    const groupId = id.slice("note-".length);
    const i = annotations.findIndex((a) => a.id === groupId);
    if (i >= 0) {
      els.notes.children[i]?.scrollIntoView({ block: "center" });
      return;
    }
  }

  doc.getElementById(id)?.scrollIntoView({ block: "start" });
}

/**
 * 把 Range 的边界规范化成文本节点位置。
 *
 * 浏览器给的 container 可能是 Element——比如选区正好停在 `</p>` 边界上，
 * 此时 offset 是**子节点索引**而不是字符偏移。直接当字符偏移用会错得离谱。
 */
function boundaryToTextPos(container: Node, offset: number, atStart: boolean): TextPos | null {
  if (container.nodeType === TEXT_NODE) {
    return { node: container as Text, offset };
  }
  if (container.nodeType !== ELEMENT_NODE) return null;

  const children = Array.from(container.childNodes);
  if (atStart) {
    for (let i = offset; i < children.length; i++) {
      const t = firstTextIn(children[i]!);
      if (t) return { node: t, offset: 0 };
    }
    // 该元素之后没有文本了，退到它前面最后一个文本节点的末尾
    const t = lastTextIn(container);
    return t ? { node: t, offset: t.data.length } : null;
  }

  for (let i = offset - 1; i >= 0; i--) {
    const t = lastTextIn(children[i]!);
    if (t) return { node: t, offset: t.data.length };
  }
  const t = firstTextIn(container);
  return t ? { node: t, offset: 0 } : null;
}

function firstTextIn(node: Node): Text | null {
  if (node.nodeType === TEXT_NODE) return node as Text;
  for (const c of Array.from(node.childNodes)) {
    const t = firstTextIn(c);
    if (t) return t;
  }
  return null;
}

function lastTextIn(node: Node): Text | null {
  if (node.nodeType === TEXT_NODE) return node as Text;
  const children = Array.from(node.childNodes);
  for (let i = children.length - 1; i >= 0; i--) {
    const t = lastTextIn(children[i]!);
    if (t) return t;
  }
  return null;
}

function openDialog(text: string, initialNote = ""): void {
  els.quote.textContent = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  els.input.value = initialNote;
  // showModal() 而不是切 class：焦点陷阱、Esc、背景 inert、关闭后焦点归还全都自带
  if (!els.overlay.open) els.overlay.showModal();
  els.input.focus();
}

function closeDialog(): void {
  if (els.overlay.open) els.overlay.close();
  pending = null;
  editing = null;
  els.viewer.contentWindow?.getSelection()?.removeAllRanges();
}

/**
 * 造一排色点。
 *
 * 从 `HL_COLORS` 生成而不是在 HTML 里写死四个 `<button>`：色点出现在两处，
 * 写死就要同步两份，加第五种颜色时漏一处不会报错，只会少一个选项。
 *
 * 三条可访问性要求（DESIGN.md §2.9 的口径）：
 *   - 必须是真 `<button>`，白拿 Tab / Enter / Space / 焦点环 / role
 *   - 必须带 `aria-label`——**颜色本身传不到屏幕阅读器**
 *   - 色值用 CSSOM 逐属性写。app 页 CSP 没有 `'unsafe-inline'`，内联 style
 *     属性会被拦掉；`el.style.x = …` 不受 CSP 管辖，与浮动按钮定位同一套做法。
 *
 * @param mode `action` = 点了就用该色划重点；`toggle` = 在弹窗里选色，带 aria-pressed
 */
function buildSwatches(
  host: HTMLElement,
  mode: "action" | "toggle",
  onPick: (color: HlColor) => void,
): Map<HlColor, HTMLButtonElement> {
  host.replaceChildren();
  const buttons = new Map<HlColor, HTMLButtonElement>();

  for (const color of HL_COLORS) {
    const paint = HL_PALETTE[color];
    const button = document.createElement("button");
    button.type = "button";
    button.className = "swatch";
    button.style.background = paint.marker;
    button.style.borderColor = paint.border;
    button.title = paint.label;
    button.setAttribute(
      "aria-label",
      mode === "action" ? `用${paint.label}标记重点` : `改成${paint.label}`,
    );
    if (mode === "toggle") button.setAttribute("aria-pressed", "false");
    button.addEventListener("click", (e) => {
      e.stopPropagation(); // 别让点击冒泡到「点空白处收起浮动按钮」那条监听
      onPick(color);
    });
    host.appendChild(button);
    buttons.set(color, button);
  }

  return buttons;
}

/** 弹窗里的色点：把当前色标成按下态 */
function syncNoteSwatches(): void {
  const current = editing?.color ?? null;
  for (const [color, button] of noteSwatchButtons) {
    const on = color === current;
    button.setAttribute("aria-pressed", String(on));
    button.classList.toggle("is-on", on);
  }
}

const markSwatchButtons = buildSwatches(els.markSwatches, "action", (color) => {
  void commitNewHighlight(color);
});

const noteSwatchButtons = buildSwatches(els.noteSwatches, "toggle", (color) => {
  if (!editing) return;
  // 只改内存里的待定值，真正落盘跟批注一起走 commitNoteEdit——
  // 否则点「取消」之后颜色已经存进去了，跟弹窗的语义对不上。
  editing.color = color;
  syncNoteSwatches();
});

/**
 * 点浮动的「标记重点」：只划重点，不写批注。
 *
 * 写盘被拒时**必须回滚 DOM**，否则屏幕上有高亮、盘上没有，
 * 用户下次打开会发现重点凭空消失，且完全不知道发生过什么。
 *
 * `color` 省略 = 走默认色且**不写颜色 token**，与加颜色分级之前的行为逐字一致。
 */
async function commitNewHighlight(color?: HlColor): Promise<void> {
  const selection = pending;
  hideMarkButton();
  pending = null;
  if (!selection || !isCurrentView(selection.context)) return;

  const context = selection.context;
  const doc = context.doc;
  if (chapterWrites.has(context.book.id, context.chapter.path)) {
    toast("这一章还在保存，请稍等片刻", true);
    return;
  }

  const body = doc.getElementsByTagName("body")[0] as unknown as Element | undefined;
  if (!body) return;

  const groupId = newId();
  try {
    applyHighlight(selection.start, selection.end, {
      groupId,
      // 不传 color 时一个 class 都不加，落盘内容与加颜色分级之前逐字相同
      ...(color ? { extraClass: hlColorClass(color) } : {}),
    });
  } catch (err) {
    // OverlapError 现在只在「叠太多层」时抛（重叠本身已经支持），
    // 它的 message 已经说清楚了原因，原样透出去比换一句笼统的更有用
    toast(err instanceof OverlapError ? errorMessage(err) : `划线失败：${errorMessage(err)}`, true);
    return;
  }
  context.win.getSelection()?.removeAllRanges();

  await persistChapter(context, () => removeHighlight(body, groupId));
}

/**
 * 弹窗里点保存：给既有高亮加 / 改 / 清批注。
 *
 * 清空输入框再保存等于删除批注——`attachNote` 本身是覆盖语义，空文本走 `detachNote`。
 */
async function commitNoteEdit(): Promise<void> {
  const target = editing;
  if (!target || !isCurrentView(target.context)) {
    closeDialog();
    return;
  }

  const context = target.context;
  const doc = context.doc;
  if (chapterWrites.has(context.book.id, context.chapter.path)) {
    toast("这一章还在保存，请稍等片刻", true);
    closeDialog();
    return;
  }

  const body = doc.getElementsByTagName("body")[0] as unknown as Element | undefined;
  if (!body) return;

  const noteText = els.input.value.trim();
  const previous = readNote(body, target.groupId) ?? ""; // 回滚基线
  const groupId = target.groupId;

  // 颜色与批注合成同一次写盘：分两次存的话，中间失败会留下「颜色改了、批注没改」
  // 的半截状态，而这一章只有一份 XHTML，本来就该是一次事务。
  const previousColor = highlightColorOf(body, groupId);
  const pickedColor = target.color;

  try {
    if (noteText) attachNote(body, groupId, noteText);
    else detachNote(body, groupId);
    // 只在真的变了时才动 class，避免给未改色的高亮平白写上 token
    if (pickedColor !== previousColor) setHighlightColor(body, groupId, pickedColor);
  } catch (err) {
    toast(`写批注失败：${errorMessage(err)}`, true);
    closeDialog();
    return;
  }
  closeDialog();

  await persistChapter(context, () => {
    if (previous) attachNote(body, groupId, previous);
    else detachNote(body, groupId);
    // previousColor 为 null 时也要还原成 null——「本来就没有颜色 token」
    // 同样是一种需要精确恢复的状态，不能退化成默认色的 token
    if (pickedColor !== previousColor) setHighlightColor(body, groupId, previousColor);
  });
}

/**
 * 序列化 → 交主进程写盘 → 刷新 UI；失败则调用方给的 `rollback` 撤销 DOM 改动。
 *
 * 新建高亮与编辑批注共用这段，保证两条路径的失败语义完全一致。
 */
async function persistChapter(context: ViewContext, rollback: () => void): Promise<void> {
  const targetBook = context.book;
  const doc = context.doc;
  setStatus("保存中…");

  try {
    const r = await chapterWrites.track(
      targetBook.id,
      context.chapter.path,
      window.nt.saveChapter(
        targetBook.id,
        context.chapter.path,
        serializeChapterDocument(doc),
      ),
    );
    if (book === targetBook) {
      annotations = r.annotations;
      renderNotes();
      renderToc();
      setStatus(`已保存 · 全书 ${r.count} 处重点`);
      if (r.warnings.length > 0) toast(r.warnings.join("\n"), true);
    }
  } catch (err) {
    // 主进程拒绝了 → 屏幕上的改动必须撤掉，保持 UI 与盘上一致
    try {
      rollback();
    } catch {
      // 回滚本身失败不再叠加错误提示；下面那条已经告诉用户保存没成功
    }
    // ⚠ 这条**永远**要弹，哪怕用户已经换了书。
    // 从前这里有 `if (book === targetBook)` 的门槛：保存进行中换书且保存失败时
    // 完全静默——那处高亮既没落盘、用户也不知道，是真正意义上的丢数据。
    toast(`「${targetBook.title}」保存被拒绝，已撤销：\n${errorMessage(err)}`, true);
    if (isCurrentView(context)) setStatus("");
  }
}

function newId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

// ---------------------------------------------------------------------------
// 侧栏
// ---------------------------------------------------------------------------

/**
 * 目录。每条是**真 `<button>`**——从前是带 click 的 `<li>`，Tab 跳过，
 * 键盘用户只能靠上/下一节一节节按过去。
 */
function renderToc(): void {
  els.toc.replaceChildren();
  if (!book) return;
  const marked = new Set(annotations.map((a) => a.chapter));

  book.chapters.forEach((ch, i) => {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "as-control toc-item";
    btn.textContent = ch.label;
    btn.title = ch.label; // 单行截断时悬停可看全
    if (marked.has(ch.href)) {
      const m = document.createElement("span");
      m.className = "mark";
      m.textContent = "●︎"; // 加 VS15 强制文本呈现，免得被渲染成彩色 emoji
      m.setAttribute("aria-hidden", "true"); // 语义交给 aria-label，避免读成「黑圆」
      btn.appendChild(m);
      btn.setAttribute("aria-label", `${ch.label}（本章有重点）`);
    }
    btn.addEventListener("click", () => void goChapter(i));
    li.appendChild(btn);
    els.toc.appendChild(li);
  });
  highlightTocActive();
}

function highlightTocActive(): void {
  // active 类挂在按钮上（样式跟着它走），并用 aria-current 让屏幕阅读器知道读到哪了
  Array.from(els.toc.children).forEach((li, i) => {
    const btn = li.firstElementChild;
    if (!btn) return;
    const active = i === chapterIndex;
    btn.classList.toggle("active", active);
    if (active) btn.setAttribute("aria-current", "true");
    else btn.removeAttribute("aria-current");
  });
}

/**
 * 右栏重点列表。
 *
 * 每条拆成两个真按钮：整条（跳原文）与删除。从前整条是带 click 的 `<li>`、
 * 删除是带 click 的 `<span>`——两者 Tab 都跳过，**删除一处重点没有任何键盘入口**。
 */
/**
 * 取这条标注该显示的颜色。
 *
 * ⚠ `a.color` 来自持久化的 index.json——可能是更新版本写的、也可能被外部改过。
 * **必须校验**再拿去查配色表或拼 class，否则一条脏记录就能往 DOM 里注入
 * 任意 class 名。校验不过就按默认色显示，而不是报错或空白。
 */
function colorOf(a: AnnotationWire): HlColor {
  return isHlColor(a.color) ? a.color : DEFAULT_HL_COLOR;
}

function renderNotes(): void {
  els.notes.replaceChildren();
  els.noteCount.textContent = String(annotations.length);
  if (!book) return;

  if (annotations.length === 0) {
    // 使用频率最高的空状态，从前是一片纯白，用户不知道下一步该做什么
    const hint = document.createElement("li");
    hint.className = "notes-empty";
    hint.textContent = "还没有重点。在正文里选中文字，旁边会浮出「标记重点」。";
    els.notes.appendChild(hint);
    return;
  }

  const labelOf = new Map(book.chapters.map((c) => [c.href, c.label]));

  for (const a of annotations) {
    const quote = a.target.selector.find((s) => s.type === "TextQuoteSelector")?.exact ?? "";
    const li = document.createElement("li");

    const del = document.createElement("button");
    del.type = "button";
    del.className = "del";
    del.textContent = "✕︎";
    del.title = "删除这处重点";
    del.setAttribute("aria-label", `删除这处重点：${quote.slice(0, 20)}`);
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      void deleteAnnotation(a);
    });
    li.appendChild(del);

    const jump = document.createElement("button");
    jump.type = "button";
    jump.className = "as-control note-item";
    // ⚠ 颜色写进可访问名，而不是只靠那根色条。色觉障碍用户与屏幕阅读器
    // 都收不到纯视觉信号——DESIGN.md §2.9 的原则在这里同样适用。
    const paintName = HL_PALETTE[colorOf(a)].label;
    jump.setAttribute("aria-label", `${paintName}重点，跳到原文：${quote.slice(0, 30)}`);

    // 色条本身是上面那句话的视觉重复，对 AT 隐藏，免得被读两遍
    const chip = document.createElement("span");
    chip.className = "note-color";
    chip.style.background = HL_PALETTE[colorOf(a)].marker;
    chip.style.borderColor = HL_PALETTE[colorOf(a)].border;
    chip.setAttribute("aria-hidden", "true");
    jump.appendChild(chip);

    const q = document.createElement("div");
    q.className = "q";
    q.textContent = quote;
    jump.appendChild(q);

    if (a.body?.value) {
      const n = document.createElement("div");
      n.className = "n";
      n.textContent = `✎︎ ${a.body.value}`;
      jump.appendChild(n);
    }

    const c = document.createElement("div");
    c.className = "c";
    c.textContent = labelOf.get(a.chapter) ?? a.chapter;
    jump.appendChild(c);

    jump.addEventListener("click", () => void jumpTo(a));
    li.appendChild(jump);
    els.notes.appendChild(li);
  }
}

async function jumpTo(a: AnnotationWire): Promise<void> {
  const targetBook = book;
  if (!targetBook) return;
  const idx = targetBook.chapters.findIndex((c) => c.href === a.chapter);
  if (idx < 0) return;
  let context = currentView;
  if (idx !== chapterIndex || !context || context.book !== targetBook) {
    context = await goChapter(idx);
  }
  if (!context || book !== targetBook || !isCurrentView(context)) return;

  const target = context.doc.getElementById(a.anchorId);
  if (!target) return;
  // 平滑滚动也要听系统的「减少动态效果」——CSS 的媒体查询管不到 JS 传的 behavior
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  target.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "center" });

  target.classList.add("nt-active");
  window.setTimeout(() => target.classList.remove("nt-active"), 1600);
}

async function deleteAnnotation(a: AnnotationWire): Promise<void> {
  const targetBook = book;
  if (!targetBook) return;
  // 破坏性操作要先问一声。从前「未保存的草稿」都有确认，真正删掉一处重点反倒没有——
  // 严重程度是反的。删除会立刻写盘，且没有 undo。
  const quote = a.target.selector.find((sel) => sel.type === "TextQuoteSelector")?.exact ?? "";
  const preview = quote.length > 30 ? `${quote.slice(0, 30)}…` : quote;
  if (!window.confirm(`确定删除这处重点吗？

「${preview}」`)) return;
  const idx = targetBook.chapters.findIndex((c) => c.href === a.chapter);
  if (idx < 0) return;
  let context = currentView;
  if (idx !== chapterIndex || !context || context.book !== targetBook) {
    context = await goChapter(idx);
  }
  if (!context || book !== targetBook || !isCurrentView(context)) return;
  if (chapterWrites.has(targetBook.id, context.chapter.path)) {
    toast("这一章还在保存，请稍后再删除", true);
    return;
  }

  const body = context.doc.getElementsByTagName("body")[0];
  if (!body) return;

  detachNote(body as unknown as Element, a.id);
  removeHighlight(body as unknown as Element, a.id);

  try {
    const r = await chapterWrites.track(
      targetBook.id,
      context.chapter.path,
      window.nt.saveChapter(
        targetBook.id,
        context.chapter.path,
        serializeChapterDocument(context.doc),
      ),
    );
    if (book === targetBook) {
      annotations = r.annotations;
      renderNotes();
      renderToc();
      setStatus(`已删除 · 全书 ${r.count} 处重点`);
    }
  } catch (err) {
    if (book === targetBook) toast(`删除失败：${errorMessage(err)}`, true);
    if (isCurrentView(context)) {
      await goChapter(idx); // 仍在原视图时才重载；不能把用户从新章节拉回来
    }
  }
}

/** 点正文里的高亮 → 在侧栏定位到它 */
/**
 * 点黄底高亮 = 写批注的入口。
 *
 * 划重点已经被浮动按钮一步做完了，所以批注得有个单独的入口。点哪段高亮就编辑哪段，
 * 弹窗会预填已有批注；清空再保存即删除批注。
 */
function bindHighlightClicks(context: ViewContext): void {
  context.doc.addEventListener("click", (e) => {
    if (!isCurrentView(context)) return;

    // ⚠ 拖选结束时，`mouseup` 之后浏览器还会补一次 `click`。
    //
    // 如果此刻正有未折叠的选区，说明用户刚划完一段、准备点浮动条上的「标记重点」——
    // **不是**要编辑脚下这处的批注。抢过去的后果很隐蔽：浮动条被 hideMarkButton
    // 收掉，弹出的却是外层那处的编辑框；用户在里面选个颜色保存，改掉的是**第一处**
    // 的颜色。症状看起来就像「新划的重点把旧的颜色覆盖了」，而实际上新的那处压根
    // 没建起来。支持重叠高亮之后这条路径才变得常走——从前在已有高亮里划会被直接拒。
    const selection = context.win.getSelection();
    if (selection && !selection.isCollapsed) return;

    const el = (e.target as Element | null)?.closest?.(`.${MARK.HL_CLASS}`);
    const gid = el?.getAttribute("data-hl");
    if (!gid) return;

    const i = annotations.findIndex((a) => a.id === gid);
    if (i >= 0) els.notes.children[i]?.scrollIntoView({ block: "center" });

    const body = context.doc.getElementsByTagName("body")[0] as unknown as Element | undefined;
    if (!body) return;

    hideMarkButton();
    // 整组高亮可能被切成多段，拼起来才是完整引文
    const quote = spansOfGroup(body, gid).map((span) => span.textContent ?? "").join("");
    editing = { groupId: gid, text: quote, context, color: highlightColorOf(body, gid) };
    openDialog(quote, readNote(body, gid) ?? "");
    syncNoteSwatches();
  });
}

// ---------------------------------------------------------------------------

function setStatus(text: string): void {
  els.status.textContent = text;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

let toastTimer: number | undefined;
/**
 * 唯一的错误通道。
 *
 * 保存被拒、导出失败、书打不开、标注未恢复全走这里，所以它必须能被朗读——
 * 从前既没有 role 也没有 aria-live，屏幕阅读器用户收不到任何报错。
 * 错误用 assertive（打断当前朗读），普通消息用 polite。
 */
function toast(msg: string, isError = false): void {
  els.toast.textContent = msg;
  els.toast.classList.toggle("error", isError);
  els.toast.setAttribute("role", isError ? "alert" : "status");
  els.toast.setAttribute("aria-live", isError ? "assertive" : "polite");
  els.toast.classList.remove("hidden");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => els.toast.classList.add("hidden"), isError ? 6000 : 2500);
}
