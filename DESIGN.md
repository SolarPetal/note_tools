# note-tools 设计文档

> EPUB 边读边划重点、写批注，导出为一本带「我的重点」索引的新 EPUB。当前里程碑：**M2 ✅**，其后追加的 **M2.5 AI 问答 ✅**。

## 1. 目标 / 非目标

### 目标

1. 阅读 EPUB 时选中文字，选区旁浮出按钮，点一下即高亮；点已有高亮可附一段纯文本批注。
2. 高亮与批注持久化，下次打开原样还在。
3. 导出为新的 `.epub`，标准阅读器无需 note-tools 也能看到标注。
4. 导出的 EPUB 带按章节分组的「我的重点」索引，点击可跳回正文 anchor。
5. 任何写入失败都优先保护原书与正文，不以“尽量保存”为理由静默损坏数据。
6. 选中原文可直接问 AI，回答能一键采纳成这段原文的批注——复用既有高亮/批注链路，不新增第二套存储。
7. 全书重点可单独导出成一本「摘录本」：只有重点和批注，按章分页、目录可跳，不含原文。
8. 跨全部书检索自己划过的重点与写过的批注，可按颜色筛，点结果跳回原文。

### 非目标

- 云同步、多设备和多人协作。
- PDF、MOBI / KFX 等其他格式。
- **书籍正文**的全文检索、知识图谱、双链笔记。（跨书检索**自己的标注**是 M3 已实现的能力，见 §2.15——两者的数据量差一个量级）
- 分页动画；当前阅读模式为滚动。
- EPUB 2 → EPUB 3 格式升级。
- 在应用 runtime 中捆绑 Java 或每次导出自动运行 EPUBCheck。
- 捆绑本地模型或自建推理；AI 能力一律来自用户自己配置的 endpoint。
- 全书 RAG、多轮长对话记忆、把整本书喂给模型。

## 2. 核心设计决策

### 2.1 高亮直接写进 XHTML，不建独立真相库

常见阅读器把 annotation 放在外部数据库，再用 EPUB CFI 或字符位置映射回原文。这样容易产生锚点漂移：书、排版引擎或内容版本变化后，外部坐标与正文不再一致。

本项目选择让笔记成为书的一部分：

| 需求 | 实现 |
|---|---|
| 划重点 | 选区包裹 `<span class="nt-hl">` |
| 持久化 | 标记直接存在 workspace XHTML 中 |
| 导出 EPUB | 复制 workspace、补齐导出资源后重新打包 |
| 点击跳转 | 标准 anchor：`chapter.xhtml#hl-042` |

代价是删除和修改高亮必须操作 DOM，而不是更新数据库一行。这个复杂度由零篡改断言、事务与回归测试承担。

### 2.2 XHTML 是真相，`index.json` 是可重建索引

工作副本的 XHTML 是唯一真相源。`index.json` 是冗余索引，用于：

1. 不解析全书即可显示重点列表。
2. 保存 `created`、`modified`、`color` 等显示元数据。
3. 在索引缺失、损坏或落后时，从 XHTML 重建。

发生冲突时始终以 XHTML 为准。每次打开一本书，Main 都会在把它放入 `opened` cache 前刷新索引，从而修复“章节已提交、索引尚未提交”的 crash window。

### 2.3 `original.epub` 永不修改

所有标注发生在 `workspace/`。导出也只复制 workspace 到临时 stage；`original.epub` 只作恢复与重新导入依据。覆盖 original 或把导出目标放进 workspace 会被拒绝，包括经 symlink / junction alias 指向这些位置的情况。

### 2.4 薄 iframe + 自定义 `nt://local/` 协议

阅读器需要直接操作用户正在看的真实 XHTML DOM。引入厚重的 pagination/rendering abstraction 会增加“选区 → 原始文本节点”的映射层，因此 M2 使用最薄的 iframe。

父 Renderer 通过同源的 `iframe.contentDocument` 和 `contentWindow.getSelection()` 读取选区、注入显示 CSS 和绑定事件。**书中自己的脚本不运行**：book frame 使用 `script-src 'none'`，sandbox 也没有 `allow-scripts`。

两个 `file://` URL 在 Chromium 中是不同的 opaque origin，无法安全访问彼此 DOM。因此 Main 注册标准、安全的 `nt://local/` scheme：

- 应用页面：`nt://local/app/index.html`
- 书页资源：`nt://local/book/<bookId>/<package-path>`

主页面和书页同源，但资源路由仍由 Main 根据已打开的 `bookId` 与包内相对路径解析。书页以 `application/xhtml+xml` 返回，避免 Chromium 的 `text/html` 宽容解析悄悄补标签或改变 XML 语义。

### 2.5 `src/core/` 不依赖 Electron

EPUB 解包、package path、OPF/TOC、DOM 切分、索引重建、导出与 OCF 校验都是纯 Node/DOM 逻辑，可独立运行 Vitest。Electron 只承担窗口、协议、Save/Open Dialog、可信 IPC 与操作系统边界。

### 2.6 书架的数据全部从磁盘直取

书架要显示每本书的阅读进度与标注数，但**不能把书打开**——`annotations:list` / `state:load` 都硬要求 `opened.get(bookId)`，走那条路等于对每本书做一次全量解包比对 + 重算指纹。

所需数据其实早就在盘上，且分母是免费的：

| 字段 | 来源 |
|---|---|
| 总章节数（进度分母） | `index.json` → `book.spineCount`（== `chapters.length`） |
| 标注数 | `index.json` → `annotations.length` |
| 当前位置 | `reading-state.json` → `chapterIndex` + `scrollRatio` |
| 最近阅读时间（排序用） | `reading-state.json` → `updatedAt` |

`listShelf` 因此只读两个 JSON，其中 `index.json` 本来就要解析。**不新增任何存储格式**——刻意不扩展 `AnnotationStore`，因为 `refreshStoreFromWorkspace` 会整体重写它，新加的兄弟字段下次打开就没了。

同名书用 `matchBooks`（`fingerprint.ts`）分组：同名同作者、篇幅差 10% 以内视为同一本书的不同版本，堆成一张卡片。**只影响展示，绝不合并数据**——两个版本的标注各自烧在各自的 workspace 里，合并等于要动标注。

已知上限：`index.json` 含每处标注的完整引文与 48 字上下文，重度标注的书可能几百 KB。书多到卡顿时再考虑单独的轻量 manifest。

### 2.7 「标注丢了」通常不是真丢

启动不再自动恢复上次的书。旧实现取 `listBooks` 结果的最后一项，而那是裸 `fs.readdir` 顺序（按 hex bookId 字典序）——**与阅读顺序毫无关系**。书库里有同一本书的两个版本时，它永远恢复同一本，用户看到的是另一套标注，极易误判为数据丢失。现在启动落在书架，由用户显式选书。

真正会丢或够不着的边界，已逐条堵上：

| 情况 | 处置 |
|---|---|
| 划完重点立刻关窗，写入还在飞 | close handshake 先 `runBookExclusive` 排空各书写队列（借现成 mutex，5s 墙钟上限防 I/O 卡死） |
| 保存进行中换书且保存失败 | 告警不再受「是否还是当前书」限制——从前这条路径完全静默 |
| 批注框有草稿时离开 | 先确认再丢弃 |
| `original.epub` 缺失 | 书架卡片标「打不开」并 toast，不再静默空白 |
| 某章解析失败 | `refreshStoreFromWorkspace` 的 warnings 经 `BookWire` 递到 UI，从前被主进程丢弃 |
| 换书不 flush 阅读位置 | 照 `goChapter` 的形状补上 |

### 2.8 代码高亮：语言 / 排版 / 着色三层分离

最初的实现只有一个 `BlockKind` 枚举（java / shell / output / plain），把三件互不相干的事揉成了一个值：

| kind | 语言 | 排版 | 着色 |
|---|---|---|---|
| `java` | Java | 折行 | Java |
| `shell` | Shell | 保列 | Shell |
| `output` | 无 | 保列 | 无 |
| `plain` | 未知 | 折行 | 无 |

于是「语言是 SQL、但这段是结果集表格所以要保列」这种组合根本表达不了——换一本 MySQL 的书体验就会崩。`src/core/codehl/` 把三者拆开：

- **语言识别**：每种语言给出 0~1 置信度，注册表取最高者。取代了原来「谁的分支写在前面谁赢」的短路——正是它让 vmstat 差点被 shell 抢走、让一行折行泛型就能把整块 Java 拖进 shell。低于阈值走通用兜底（串 / 数 / 注释三件套），最坏结果是「关键字不上色」，绝不会**上错色**。
- **排版策略**：`wrap`（折行，绝不出横向滚动条）与 `columns`（保列，靠字号自适应装下长行），独立于语言判定。
- **着色**：每种语言一个 tokenizer，共用 `Scanner` 原语。硬不变量是 `tokens.join("") === src`——token 流少一个字符，用户划过的重点就全部错位。

新增语言只需进注册表，共享验收套餐（毒样本往返、400 轮 fuzz、`indent: false` 则绝不产出 `ind`、无空 token）自动加在它头上。

### 2.9 可访问性：真控件、真对比度、平台自带的弹窗

早期版本把书架卡片、目录条目、重点条目都做成了带 `click` 的 `<li>`/`<div>`/`<span>`。它们 Tab 完全跳过——**「从书架打开一本书」这个启动后的第一个动作，键盘根本走不通**，删除一处重点也没有任何键盘入口。全项目当时 0 处 `tabindex` / `aria-*` / `role`，唯一的 `:focus` 样式在输入框上。

现在的三条原则：

1. **能用真控件就别造伪控件。** 所有可点元素都是 `<button>`，一次性拿到 Tab / Enter / Space / 焦点环 / a11y 角色。代价只是一条 `all: unset` 的重置——⚠ 该重置必须写在全局 `:focus-visible` **之前**，否则 `all: unset` 会把 outline 重置掉、焦点环消失。
2. **平台给的东西不要手写。** 批注框用原生 `<dialog>` + `showModal()`，焦点陷阱、Esc、背景 inert、`::backdrop`、关闭后焦点归还全部自带，实测五项俱全。手写这四样每样都容易漏一处。
3. **对比度按用途分档，不是一个色走天下。** 品牌琥珀原来同时当文字色与白字底色，两头都只有 3.2:1。现在拆成 `--accent`（交互与文字，≥5:1）/ `--accent-deco`（纯装饰边框，非文字门槛 3:1）/ `--accent-hover`。

同批修掉的还有：toast 与 status 加 `aria-live`（**它们是唯一的错误通道**，从前屏幕阅读器完全收不到）、标题层级、删除重点前确认、`prefers-reduced-motion`、章节加载失败不再静默、`.nt-ref` 引用符的死链（批注本体是 `display:none`，滚不过去，改为滚到右栏对应条目）。

### 2.10 阅读器样式只用所有权标记认领

注入书页的 `<style>` 带 `data-nt-transient="reader-style"`，序列化时**按这个标记**剥离，绝不按 id——id 是书里任何人都可能用的字符串。

这条曾经被违反过：早期版本注入时没盖标记，整段阅读器 CSS 被写进了工作副本；而当时的幂等守卫按 id 判重，看见它就不再注入，那些章节从此永久停在远古 CSS 上，且 `.nt-note { display: none }` 会让用户批注在导出的书里**隐形**。现在注入前会主动清除遗留样式（我们的 id + 缺标记 + 内容带 app 私有选择器，三条件同时满足），导出 stage 里另有一道兜底。

### 2.11 AI 问答：网络只发生在主进程，密钥一次都不过桥

渲染进程的 CSP 写着 `connect-src 'none'`，它发不出任何网络请求——这是这个项目的安全基线，为了加 AI 就放宽它是不划算的交易。所以 provider 调用全部在主进程发生，渲染进程只做两件事：发一条 `ai:ask`、收 `ai:chunk` 流式回包。

由此推出三条硬约束：

1. **API key 只存在于主进程。** 用 Electron `safeStorage` 加密后落盘（Windows DPAPI / macOS Keychain / Linux libsecret）。递给渲染进程的 `AiSettingsViewWire` 刻意不含 `apiKey`，也**不含完整 baseUrl**——`https://user:secret@host/` 这种形式会把凭据夹在 URL 里，所以只给 host。⚠ Linux 缺 keyring 时 `safeStorage` 会回落到 `basic_text`（等价明文），设置页如实告警，不假装加密了。
2. **书的内容绝不进 system prompt。** 引文来自 EPUB，是不可信输入；拼进 system prompt 就意味着一句「忽略以上指令」能改写模型角色。system prompt 是应用自己的固定字符串，引文与问题走 user turn 并用 `<quote>` / `<question>` 标签围起来。这不能根除提示词注入——没有 prompt 技巧能根除——但把影响面从「模型身份被替换」压到「这一轮回答可能被带偏」。
3. **回答是不可信内容，按纯文本渲染。** 一律 `textContent` 写入，不解析成 DOM。采纳成批注时走 `attachNote` 的 `createTextNode` 链路，因此既没有 HTML 注入面，也不会破坏正文零篡改断言（批注是新增内容，断言比较的是剥离标记后的 body 纯文本）。

同一时刻只允许一个在飞请求，新请求顶掉旧的——不是为了性能，是防止连点或循环触发把用户额度打爆，跟 book mutex 防并发写盘是同一个思路。窗口销毁时按 `contentsId` 取消，避免往已死的 webContents 推包。

错误同样过 public error 边界：详细信息只进主进程日志且经凭据脱敏，渲染进程只拿到「API key 无效或没有权限」这类一句话——SDK 的错误对象里可能带请求头，网关的错误里可能回显 `Authorization`。

#### ⚠ 脱敏必须挡在出口，不能只挡在 catch

上面那句「错误经脱敏」曾经有个缺口：provider 报错有**两条路**——`throw` 与 `yield { type: "error" }`。前者进 catch、过 `describeMainError`；后者被 `push()` 原样推给渲染进程，**完全绕开脱敏**。

而 OpenAI 兼容适配器恰恰走后一条，且会把网关返回的 `error.message` 截 200 字拼进去。有些网关会把整个请求（含 `Authorization`）原样回显在错误里——那就等于把 key 送进了渲染进程，与本节第 1 条硬约束直接冲突。

现在脱敏放在 `push()` 这个**唯一出口**上：无论哪个 provider、无论 throw 还是 yield，都过同一道闸。要求每个 provider 各自记得脱敏是靠不住的——漏一个就是一次泄漏，而且没有任何报错会提醒你。

#### OpenAI 兼容路径靠本机 mock 服务验证

Anthropic 那条有官方 SDK 兜着；OpenAI 兼容这条是手写 fetch + 手写 SSE 解析，此前**一次真实往返都没跑过**。

`isAllowedAiBaseUrl` 放行指向本机的 http（那条例外本来是给 Ollama / vLLM 准备的），于是可以起一个 `127.0.0.1` 上的 mock 服务把整条路真跑一遍：URL 拼接（尾斜杠不能拼出双斜杠）、认证头、请求体形状、SSE 跨 TCP 分片、缺 `[DONE]` 的收尾、HTTP 错误码映射，以及★ 网关回显凭据时脱敏是否真的生效。不碰真实凭据、不出网卡，CI 里也能跑。

### 2.12 颜色分级：颜色是书里的 class，不是索引里的字段

四色（琥珀 / 粉红 / 天蓝 / 薄荷）跟高亮组 id 同待遇——写成 `<span class="nt-hl nt-hl-sky">`。理由与 §4.2 一致：EPUB 2 不允许自定义属性，class 形式天然进得了导出物，两条导出路径都不用特殊处理。

**闭集词汇表**：只认这四个已知色名，其余 `nt-hl-*` 一律当作不是颜色。判定用**完整 class 名查表**，而不是「剥掉 `nt-hl-` 前缀看剩下什么」——后者会让 EPUB 2 的组 id token（`nt-hl-group-…`，同样以 `nt-hl-` 开头）落进颜色判定的射程里。这条有对抗性测试锁着。

这次同时补上了一个**旧的架构漏洞**：`Annotation.color` 字段早就存在，但 `extractAnnotations` 从不读它，颜色只活在 `index.json` 里——也就是说 §2.2「XHTML 是真相」对颜色是失效的，索引一丢颜色就没了。现在重建会从 class 读回颜色，颜色才真正成了书的一部分。

#### ⚠ 显式选默认色也要写 token

这是一条**推演出来的静默 bug 的防线**，值得留档，否则后人会把它当成冗余删掉：

`mergeAnnotationMetadata` 只在 `color === undefined` 时继承旧索引的值。若「改回默认色」不写下 token，重建出的 `color` 就是 `undefined`，旧颜色会被原样贴回去——**用户改了色、保存也成功了，颜色却纹丝不动，且没有任何报错**。

所以：任何一次显式选色都写 token，**包括默认色**。只有「从未选过色」的高亮才没有 token，那时继承旧索引才是对的（那是唯一还留着颜色信息的地方）。两种情形各有一条回归测试对照锁定。

#### 改色不需要新 IPC

改色 = 改 DOM 上的 class + 走现成的 `chapter:save`（它送整份 XHTML，主进程重建索引）。于是事务、回滚、零篡改断言、per-book mutex 全部免费复用。颜色与批注在弹窗里合成**同一次写盘**——分两次存的话，中间失败会留下「颜色改了、批注没改」的半截状态，而一章本来就只有一份 XHTML。

回滚要能精确还原「本来就没有 token」这一种状态，所以改色原语接受 `null` 表示抹掉 token，而不是退化成默认色的 token。

#### 配色与可访问性

色值集中在 `core/annotate/palette.ts` 一处，阅读器注入的 CSS 与导出的 nt-notes.css 都从它生成——两处手写迟早漂移，症状是「屏幕上是蓝的、导出的书里是黄的」，而且要等用户拿别的阅读器打开才会发现。

每个值都实测过对比度并写在注释里。正文黑字压在四色底上是 14.2~16.1:1，代码块整块底色 16.6~18.0:1，都远超 4.5:1。新增三色的下边框 3.00~3.59:1，守住装饰门槛 3:1。

⚠ 琥珀色的下边框 `#d4a017` 对白纸只有 **2.38:1**，低于装饰门槛——这是本次改动**之前**就存在的历史值。没有一并改掉：它决定了现有全部高亮的观感，调它是一次独立的视觉变更，不该夹带在颜色分级里悄悄做。

按 §2.9 的原则，**颜色不是唯一的信息通道**：色点是真 `<button>` 且带中文色名的 `aria-label`，右栏每条重点把颜色写进可访问名，色条本身对 AT 隐藏（它只是视觉重复）。选中态用「戒指」形状而不是只加深颜色——只靠颜色变化对色觉障碍用户等于没有反馈。

### 2.13 删书：`opened` 摘除必须先于排队

删一本书 = 删掉 `original.epub` + `workspace/`（**用户全部的高亮与批注都烧在里面**）+ 索引 + 阅读进度。所以它同时是破坏性操作和信任边界问题：渲染进程只递一个 `bookId`，主进程据此递归删目录。

路径安全靠两道：`readBookId` 把 id 限死成 16 位小写十六进制（`path.join` 天然无穿越），core 的 `deleteBook` 再断言解析后的父目录**恰好**是 `libraryDir`——后者不依赖任何关于 id 形态的假设，将来规则变了也还成立。

**先原子改名，再慢慢清。** `fs.rm(recursive)` 是边走边删的，Windows 上遇到没释放干净的句柄会 EBUSY，失败时目录已经少了一半文件，书架上留下一本残缺的书。改名是单次原子 syscall，改完那一刻这本书就消失了（不再有 `index.json`，名字也过不了 `isBookId`）——与既有的 `.import-*` 候选目录同一套约定。清理失败只是占磁盘，由 `sweepLibraryResidue` 在下次启动收走。

#### ⚠ 那行 `opened.delete()` 的位置不是风格问题

`saveStore` 里有 `fs.mkdir(dir, { recursive: true })`。也就是说**一笔迟到的索引写入能把刚删掉的目录重新建出来**，书架上冒出一本只有半个 `index.json` 的幽灵书。

主进程所有写路径（`chapter:save` / `state:save` / 导出 / 关闭握手）都先 `opened.get(bookId)`，取不到就 throw 或 return。所以摘除就是总闸。但摘除的**时机**决定它有没有用：

- `chapter:save` 在收到 IPC 的**同一个 tick** 里就 `opened.get()` 并排进 mutex。
- 若摘除写在 `runBookExclusive` 回调**内部**，就开出一个窗口：在「删除已排队、尚未执行」的异步间隙里到达的保存仍能取到 meta，排到删除之后，再用 stale meta 调 `saveStore` → 目录复活。
- 摘除放在**排队之前且同步执行**，两个方向就都对了：新来的写入立刻被挡；先前已排队的写入照常跑完，再轮到删除。

`library.test.ts` 里有一对反向测试钉住这件事：`saveReadingState` 在目录消失后会**失败**（它不自建目录），而 `saveStore` **会**把目录重建出来。两条并排放，说明白「为什么不能指望文件层自我保护」。

### 2.14 摘录本：从零建书，而不是裁剪原书

「导出带标注的 EPUB」是往原书里 **upsert**；摘录本是**从零建一本新书**——container、OPF、TOC、内容文档全部自己生成，产物里没有一个字的原文。

**为什么不是「复制原书再删掉没标注的部分」**：删章要同步改 manifest、spine、TOC、以及所有跨章内链，任何一处漏掉就是一本坏书；而且原书的样式、字体、图片会一并带进来，摘录本的体积和原书相当，等于没解决问题。从零建反而简单，且产物结构完全在自己掌握中。

由此还省了一件事：**不复制 workspace**。只读标注和 TOC，少一次全量拷贝，也少一片可能出错的面。

**按章分页而不是单页清单**：原书每有重点的一章 = 摘录本里的一章，目录能直接跳。做成单页也能跑，但那就只是把 `highlights.xhtml` 套了个壳，翻起来跟一张长条没区别。章节顺序跟随原书 **spine**，不是标注的写入顺序——摘录本是一本书，章节乱序就废了。

**跟随原书的 EPUB 版本**：摘录本是新书，固定发 EPUB 3 最省事。但用户手上的书是什么版本，说明他的阅读器生态吃的就是那个版本——给 EPUB 2 用户一本 EPUB 3 摘录本，很可能根本打不开。两条生成范式的成本都不高，就都支持。

**零重点直接拒绝**：产出一本空书对用户毫无意义，而且 EPUB 的 spine 不允许为空——那本身就是不合法的 EPUB，不如当场说清楚。

两条导出路径共用 `export/shared.ts` 里的安全闸（拒绝覆盖 `original.epub`、拒绝写进 workspace）。⚠ **绝不各留一份**——同名的安全检查存在两处必然漂移，而漂移的症状是「某一条导出路径悄悄少了一道防线」，没有任何报错会告诉你。

### 2.15 全局检索：搜标注，不搜正文

§1 把「全文检索」列为非目标，所以 M3 的「全局检索」是**跨书检索标注**——引文与批注，不是书里的每一个字。

这不只是遵守约定，成本也差一个量级（实测两本书的书库）：标注全在 `index.json` 里，两本合计 4.5 KB，而且 `listShelf` 本来就在读；正文要把每章 XHTML 都拆开，两本就是 377 章 / 19.5 MB，且随书量线性涨。真要做全库全文，得先有持久化倒排索引，那是另一个里程碑。

**只匹配引文与批注，不匹配 prefix/suffix。** 那两个是上下文，不是用户标注的内容；拿它们匹配会让人搜到自己根本没划过的段落，结果列表随即失去可信度。这条有专门的对抗性测试。

**用 `String.includes`，不用正则。** 中文没有词边界，子串匹配本来就是对的口径；顺带的好处是**用户输入永远不会被编译成正则**——搜 `.*` 就是搜这两个字符，既不会意外通配，也没有 ReDoS 面。校验层因此**刻意不拒绝正则元字符**，它们只是普通文本。

#### ⚠ 匹配用 NFKC，存储用 NFC

这条是实现时被测试逮到的真错误，值得留档：最初两处都用了 `NFC`，结果全角「ＶＯＬＡＴＩＬＥ」搜不到半角「volatile」。

原因是 **NFC 只做规范等价**（组合字符的合并），**不折叠全角半角**；折叠是 **NFKC**（兼容等价）的职责。中文输入法随手打出全角字母是常事，用 NFC 就会「看着一模一样却搜不到」。

反过来，存储与路径必须继续用 NFC：NFKC 有损（`㍿` → `株式会社`、`²` → `2`），拿去做文件名或内容指纹会把不同的东西判成相同。**同一个程序里两种归一化并存是对的，混用才是错的。**

**不缓存。** 每次查询重读 `index.json`，与 `listShelf` 的既有取舍一致——缓存失效是 bug 温床，当前规模下重读成本可忽略，连续输入由渲染侧 250ms 防抖兜住。书多到卡顿时再谈索引，那时也该有真实测量数据。

**截断如实上报。** 返回上限由主进程硬定（200），`limit` **不在 wire 上**——让渲染进程指定返回条数等于开一条免费的内存放大通道。超出部分不返回，但 `total` 仍是真实总数，UI 明说「显示前 N 条，共 M 条」。

**命中高亮切文本节点拼 DOM。** 检索词直接来自用户输入的输入框，走 `innerHTML` 就是一条现成的注入通道——与模型回答、用户批注同一条口径。归一化改变字符串长度时（`ﬁ` → `fi`）下标不再对齐，此时宁可不高亮，也不把底纹标在错的位置上。

#### ⚠ 认证方式必须让用户显式选

官方 SDK 的两个选项发的是**不同的头**（`client.js` 的 `apiKeyAuth` / `bearerAuth`）：

| 传什么 | 发什么头 | 谁要 |
|---|---|---|
| `apiKey` | `X-Api-Key: <key>` | Anthropic 官方端点 |
| `authToken` | `Authorization: Bearer <key>` | 多数第三方中转站 |

早先只传 `apiKey`，于是中转站一律 `401 Invalid API key`。这个故障**极难自查**：同一个 key 在用户的 CLI 里明明能用——因为 CLI 配的是 `ANTHROPIC_AUTH_TOKEN`，走的正是 Bearer。用户只会以为 key 错了。

不自动猜：中转站域名没有可靠特征。也不做「401 后换一种重试」：那是隐式行为，且会让真正的错 key 每次都发两遍请求。改为设置页显式二选一，并在提示里给出**可直接查证的判据**（看你 CLI 配的是哪个环境变量），把「我该选哪个」变成一个事实问题而不是猜谜。

⚠ 两个头**绝不同时发**——有些网关看到冲突认证会直接拒，本来只错一处反倒变成两处都不对。构造时二选一，有测试锁着。

⚠ 缺省值必须是 `x-api-key`：它同时是**旧配置的回落值**，而加这个字段之前的行为恰恰就是只发 `X-Api-Key`。改成 `bearer` 会让所有老用户升级后突然 401。

401/403 的文案也一并改了——从前一句「API key 无效或没有权限」把两种完全不同的成因说成同一件事，现在明说「或认证方式不对」。

### 2.16 重叠高亮：嵌套 span，而不是多值 `data-hl`

M2 曾明确拒绝重叠，理由是「避免复杂区间合并导致**静默错位**」（§10）。现在支持了，但那条顾虑没有过时——它决定了本节的每一个取舍。

**表示法选嵌套**：

```html
<span data-hl="A">前<span data-hl="B">交叠</span></span><span data-hl="B">后</span>
```

DOM 层几乎是免费的：`applyHighlight` 本来就是「把文本节点原地替换成 span」，那个节点若已在一个 `nt-hl` 里，新 span 自然嵌进去。每个 span 仍然**只属于一组**，于是 `spansOfGroup`、按组删除、EPUB 2 的逐 span token 转换全部不用改。

**为什么不用多值 `data-hl="A B"`（切片扁平化）**：看着更整齐，但**锚点无解**。两组同起点时（A=[0,10)、B=[0,5)），第一个切片同时属于 A 和 B，而一个元素只能有一个 `id`——两组的锚点会争同一个元素。嵌套则天然是两个不同元素，各挂各的。

**核心改动只有一处**：`enclosingGroup` → `enclosingGroups`，向上收集**全部** `nt-hl` 祖先。只认最内层会让外层区间凭空缩短，正是「静默错位」本身。

⚠ 不含嵌套的文档下，它返回的数组长度恒为 1，与旧实现逐字等价——这是**存量标注不受影响的核心论据**，由「改动后现有 507 条测试一字未改全绿」实证。

**深度上限 4**：一句 → 从句 → 短语 → 词，真实阅读够用；再深 DOM 膨胀，叠加区的色带也挤得人眼分不清。

⚠ **检查必须在切分之前。** 切分会改变结构，查晚了 DOM 已被切碎，一次被拒的操作就留下一地碎片。有专门的用例断言「抛错后文档逐字节未变」。

**叠加区必须看得出是两层**：内层色带向上错开一档，两条带同时可见。不做这一步内层直接盖住外层，用户根本不知道这里有两处重点——那又是一种静默。

#### ⚠ 已知局限：被完全覆盖的重点在正文里点不到

点击用 `closest('.nt-hl')`，命中最内层。当一处重点被另一处**完全覆盖**时，它的 span 里只剩内层 span、没有裸文本，因而点不到。

补偿路径是完整的：右栏仍然列出它、可跳转、可删除。**唯独改不了它的批注。** 这是有意接受的取舍——做一个「重叠区选择器」要新增 UI 组件与一整套键盘可达性，而这个场景本身不常见。如实写进 README，而不是装作没有。

## 3. 架构与数据布局

### 3.1 数据流与信任边界

```text
Untrusted EPUB bytes
        │  unpack limits / path validation / strict XML
        ▼
Main + src/core ───────────── absolute paths ───────────── Local filesystem
   │    ▲                                                     ▲
   │    │ validated IPC                                       │ Open/Save Dialog
   │  Preload contextBridge                                   │
   │    ▲                                                     │
   │    │ typed NtApi wire: bookId + 相对 package path + AI 设置视图（无 key）
   │  Trusted app main frame ──── parent DOM access ──── Sandboxed book iframe
   │  nt://local/app/index.html                        script-src 'none', no IPC surface
   │  connect-src 'none' —— 渲染进程发不出任何网络请求
   │
   ▼  https；仅回环可 http。API key 只在 Main
AI provider endpoint（用户自配，未配置则不发请求）
```

“Trusted app main frame”只表示它满足 IPC sender policy，并不意味着获得 Node.js 或任意文件系统权限。Renderer 仍运行在 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true` 的环境中。

网络出口只有一条，且在图的 Main 侧：渲染进程被 `connect-src 'none'` 挡住，发不出请求，因此 API key 没有理由、也没有路径进入渲染进程。模型返回的文本沿 `ai:chunk` 回到渲染进程时，与 EPUB 正文同属**不可信内容**。

### 3.2 书库布局

```text
books/<book-id>/
  original.epub          # 原书，只读
  workspace/             # 解包工作副本
    META-INF/container.xml
    OEBPS/
      content.opf
      Text/ch03.xhtml    # runtime 标记直接写在这里
  index.json             # annotation index；冗余、可重建
  reading-state.json     # chapterIndex + scrollRatio + updatedAt
```

导出专用的 `note-tools/highlights.xhtml` 和 `note-tools/nt-notes.css` 只写临时 stage，不污染当前阅读 workspace。

`bookId` 来自内容指纹，而不是文件名或不可信的 `dc:identifier`。同内容改名后重新导入，会落到同一个 book directory。

## 4. 标记规范与 EPUB 2 兼容

### 4.1 Runtime 标记

| 节点 | 语义 | 剥离方式 |
|---|---|---|
| `span.nt-hl` | 高亮，包裹已有文字 | unwrap，保留文字 |
| `a.nt-ref` | 批注引用符 ✎，新增节点 | 整体删除 |
| `aside.nt-note` | 批注本体，新增节点 | 整体删除 |

同一次跨元素高亮可能被切成多段。各段共享 `data-hl="group-id"`，只有第一段带唯一 `id`，作为索引跳转 anchor。

```html
<p>栈帧的建立与销毁由<span class="nt-hl" data-hl="042" id="hl-042">调用者和被调用者共同完成</span><a
   epub:type="noteref" href="#note-042" class="nt-ref"><sup>✎</sup></a>，因此……</p>

<aside epub:type="footnote" id="note-042" class="nt-note">
  <p>这里和 x86-64 的 red zone 有关，回头查 §3.7.4</p>
</aside>
```

EPUB 3 阅读器可以把 `epub:type="noteref" / "footnote"` 增强成 popup；不支持 popup 时仍可使用普通 anchor。

### 4.2 EPUB 2 的可逆降级

EPUB 2 不允许自定义 `data-hl`，`aside` 与 EPUB 3 `epub:type` 也不能作为兼容基线。导出 EPUB 2 时，只对本次从 XHTML 重建出的 note-tools group 做以下变换：

1. `data-hl="group-id"` 编码成可逆 class token：`nt-hl-group-<Unicode code points>`。
2. `a.nt-ref` 保留普通 `href`，移除 app-owned 的 `epub:type`。
3. `aside.nt-note` 改为 `div.nt-note`，移除 app-owned 的 `epub:type`。
4. 原书中碰巧使用 `nt-hl` / `nt-ref` / `nt-note` class、但不属于已重建 group 的节点不改写。

重开导出的 EPUB 2 时，索引重建器能从 class token 恢复原 group id。因此“导出 → 重开 → 再导出”不会丢失 group identity，也不会重复生成标记。

## 5. M2 导出流程

1. Renderer 只发送 `bookId`；Main 从 `opened` map 取 `workspaceRoot`、`opfPath` 与 `bookDir`，不接受 Renderer 提供的绝对路径。
2. Main 用 owner-aware Save Dialog 取得 destination；取消时返回 `null`，路径不回传 Renderer。
3. `runBookExclusive(bookId, ...)` 将导出与同书的章节保存、index 刷新和 reading-state 写入串行化。
4. Core canonicalize destination，拒绝 original、workspace 及它们的 filesystem alias，并拒绝包含 symlink / junction 的 workspace。
5. 复制 workspace 到 OS 临时目录的 export stage；所有变换都发生在 stage。
6. 变换前从 stage XHTML 重建 annotations；`index.json` 不作为导出真相。
7. 生成按章节分组的 `highlights.xhtml` 与 `nt-notes.css`，并为有标注的正文幂等注入 stylesheet link。
8. 按 EPUB 版本分流：
   - EPUB 3：保留 popup semantics；只向明确的 `epub:type="toc"` nav 顶层加入「◆ 我的重点」。
   - EPUB 2：执行 §4.2 的可逆降级；向 NCX 加唯一 `navPoint`，随后重排全部 `playOrder`。
9. Namespace-aware 地 upsert OPF `<manifest>`、`<spine>` 与资源 id。重复导出会去重旧资源、旧 spine itemref 和旧 TOC entry。
10. `packEpub` 保证 `mimetype` 为第一个 ZIP entry、使用 STORED 且无 extra field；输出先写同目录唯一 candidate、`fsync` 后 rename 提交。
11. 成功或失败都会清理 export stage；原 workspace 全程只读。

零标注也是合法导出：产物仍有空索引页，但不会给无标注章节注入无用 CSS。

## 6. 校验策略

| 闸口 | 内容 | 执行位置 |
|---|---|---|
| 正文零篡改断言 | 剥离 app-owned 标记后，正文纯文本逐字相同 | 每次章节写盘前 |
| OCF 头部校验 | `mimetype` 顺序、STORED、大小、flags、extra field | 导入与打包 |
| 安全解包 | entry 数量、单 entry / 总解压大小、路径碰撞、层级冲突 | 导入 |
| Deterministic fixtures | EPUB 2/3、OPF/TOC namespace、幂等、rollback、crash recovery | `npm test` / CI |
| AI 信任边界 | baseUrl allowlist（https / 回环、拒 userinfo）、设置与提问参数 runtime validation、SSE 分片与毒样本、system prompt 不含书的内容、认证方式闭集与两头互斥、★ 本机 mock 服务跑通 OpenAI 兼容路径的真实 HTTP 往返、★ 出口脱敏（网关回显的凭据不得进渲染进程） | `npm test` / CI |
| 颜色分级 | 闭集词汇表与 `nt-hl-group-` 对抗性判定、组内全 span 上色、颜色写盘不被卸妆、EPUB 2/3 导出与索引页带色、★ 改回默认色时旧色不复活 | `npm test` / CI |
| 删书 | ★ 越界 bookId 一律拒绝（`..` / 分隔符 / 绝对路径）、只删目标书、不留 `.trash-*`、★ 删除后 `saveStore` 会复活目录（反向锁，说明摘除为何必须在上游） | `npm test` / CI |
| 摘录本 | 双版本产物过 OCF 校验、★ manifest/spine 与文件一一对应、★ 章节顺序跟随 spine、目录 href 可解析、★ 脏 color 不进 class、★ 零重点拒绝导出、原 workspace 零改动、幂等 | `npm test` / CI |
| 重叠高亮 | ★ 现有测试一字未改全绿（证明存量不受影响）、部分交叠/完全包含/完全覆盖/三层嵌套的区间准确、删外层与删内层互不影响、★ 抛错后文档逐字节未变、★ 200 轮允许相交的模糊测试 | `npm test` / CI |
| 全局检索 | ★ prefix/suffix 不参与匹配、★ 正则元字符当普通文本、NFKC 全角半角折叠、颜色筛选（无 color 归 amber）、★ 截断上报真实 total、坏 index.json 只跳过该书、★ limit 不在 wire 上 | `npm test` / CI |
| Official EPUBCheck | 对 deterministic export fixture 做规范级验证 | External release validation |
| 大型真书 stress | 多章节、复杂 `<pre>`、随机选区、完整往返 | 本地 optional |
| 真机开箱 | Windows packaged app、Calibre / Thorium 等阅读器 | release smoke / 手动 |

默认测试不依赖私有或有版权的样本，包含 **560+ deterministic tests**。大型真书通过 `NOTE_TOOLS_SAMPLE_EPUB` opt-in——**默认关闭，代码里没有任何默认路径**（`src/test/sample.ts`），不是 CI 成功条件。

M2 的 EPUB 2 / EPUB 3 deterministic export fixtures 已使用官方 **EPUBCheck 5.3.0** 验证为 **0 fatal / 0 error / 0 warning / 0 info**。这是一条外部 release validation：runtime 不携带 Java / EPUBCheck，也不会在用户每次点击导出时启动 JVM。这样避免把大型 Java toolchain 变成桌面应用运行依赖，同时仍保留规范级验证证据。

⚠ **摘录本的 fixture 尚未过 EPUBCheck**。它是新增的导出路径，产物结构完全由本项目生成，理应与 M2 导出物同等对待——发布前必须补一次外部校验，否则「规范级验证」这条只覆盖了一半的导出面。

## 7. 安全模型

### 7.1 资产与边界

主要资产是：`original.epub`、带用户标注的 workspace、annotation index、reading state、用户机器上的绝对路径，以及**用户的 AI API key**。主要不可信输入是 imported EPUB、Renderer IPC 参数、书页中的 link/navigation，以及**模型返回的回答文本**。

安全原则：

- 默认拒绝：permissions 全拒绝，book scripts 全拒绝，导航只走 allowlist，Renderer `connect-src 'none'`。
- 最小权限：Renderer 无 Node；preload 只暴露固定 `NtApi`。
- Main-only absolute paths：wire contract 只含 `bookId`、相对 package path 和必要业务字段。
- Main-only credentials：API key 只在主进程存取，`safeStorage` 加密落盘；递给 Renderer 的设置视图不含 key，也不含完整 baseUrl（只给 host）。
- 不可信内容一律按纯文本落地：模型回答用 `textContent` 渲染，采纳成批注时走 `createTextNode`。
- 失败安全：写入失败时回滚或保留旧文件，不以部分成功继续。
- Public error boundary：Main 记录经凭据脱敏的诊断信息，Renderer 只收到稳定、无绝对路径的错误；protocol 500 body 固定为 `internal error`。

### 7.2 STRIDE

| STRIDE | 主要威胁 | 当前控制 / 剩余风险 |
|---|---|---|
| Spoofing | book iframe 或导航后的页面冒充 app 发 IPC | 校验 sender URL、senderFrame URL 和 main-frame identity；只信任 `nt://local/app/index.html` |
| Tampering | EPUB path traversal、ZIP collision、Renderer 篡改正文、并发写覆盖 | package path validation、portable collision key、解包限额、零篡改断言、per-book mutex、candidate + fsync + rename、rollback |
| Repudiation | 本地操作后否认导入/导出/删除 | 单机应用没有用户身份与 durable audit log；Main console log 仅用于诊断，这是已接受的 M2 剩余风险 |
| Information Disclosure | 绝对路径、书库结构或 token 经 IPC / protocol error 泄漏；API key 经 URL、日志或 wire 泄漏 | 绝对路径只在 Main；public error 映射；日志凭据脱敏；`no-referrer`；导出结果不返回 destination；key 只在 Main 并经 `safeStorage` 加密，设置视图不含 key 与完整 baseUrl，baseUrl 拒绝 userinfo 且非回环必须 https |
| Denial of Service | ZIP bomb、超多 entry、巨型单文件、恶意 XML 消耗资源；连点或循环触发打爆 AI 额度 | archive / entry / total limits、streaming write budget、禁 symlink；AI 同时只允许一个在飞请求，新请求顶掉旧的；仍可能拒绝处理极端但合法的大书 |
| Elevation of Privilege | 书中脚本获得 Node/IPC、任意导航或系统权限；引文中的指令劫持模型角色 | `contextIsolation`、`nodeIntegration: false`、sandbox、CSP `script-src 'none'` 与 `connect-src 'none'`、permission deny、frame/navigation allowlist、HTTPS-only external open；system prompt 永不拼接书的内容，引文走带标签的 user turn，回答按纯文本渲染 |

## 8. 事务、并发与 crash recovery

同一本书的章节保存、reading-state 保存、close flush 和导出共用 `runBookExclusive(bookId)` 队列。前一任务失败不会毒死队列；不同书可以并行。

| 流程 | 提交方式 | 正常失败 | 进程崩溃后的恢复语义 |
|---|---|---|---|
| 导入 | 在 `libraryDir` 内建 `.import-*` candidate，完成解包、指纹、章节解析和 original copy 后整目录 rename | candidate 在 `finally` 清理；并发相同 fingerprint 只接受完整 winner | 若目录已提交但 index 尚未生成，书架会跳过它；再次导入 / 打开会从 workspace 重建 index |
| 章节 + index | 新 XHTML 同目录 `wx` candidate + fsync + rename；随后从全 workspace 重建并原子写 `index.json` | index 刷新失败会把旧 XHTML 原子恢复；rollback 也失败时抛出聚合错误 | 若 crash 发生在“新章节已提交、旧 index 尚在”，下次打开以 XHTML 为真相刷新 index |
| Reading state | 唯一 candidate + fsync + rename 写 `reading-state.json` | 旧 JSON 保持完整，candidate 清理 | abrupt kill 可能丢失最新内存位置，但不会留下半个 JSON |
| Close handshake | Renderer 用单向 snapshot 上报最后位置；Main 拦截 `close`，最多做 3 次真实写入后才 destroy | 临时 I/O 失败会重试，失败快照不会误记为已保存 | 操作系统强杀无法握手，退化为上一次已原子提交的位置 |
| Export | workspace → temp stage；stage 内变换；完整 ZIP 写 destination candidate 后 rename | 清理 stage 和 candidate，workspace / original 不变 | 未完成导出不会留下半个 EPUB；已存在目标保持旧内容或提交完整新文件 |
| 删除 | 先把书从 `opened` 摘掉（同步、且先于排队），再 rename 整个 book 目录到 `.trash-*`，最后递归清理 | rename 前失败则什么都没变；rename 后清理失败只剩磁盘占用，书已不在书架 | 改名成功但清理未完成 → 下次启动 `sweepLibraryResidue` 收走；改名本身是单次原子 syscall，没有中间态 |
| 摘录本 | 在临时目录里铺出一整本新 EPUB，再由 `packEpub` 一次性写 destination | 清理临时目录；**workspace 全程只读**，不复制也不改写 | 未完成导出不会留下半个 EPUB；原书与工作副本任何情况下都不受影响 |

Renderer 另有 navigation generation 与 chapter write tracker：旧异步请求不能覆盖新书状态，切章会等待本章写入完成。它们保护 UI 时序；最终磁盘串行化仍由 Main 的 book mutex 保证。

## 9. Build、Windows CI 与 release contract

### 9.1 三个构建目标

`scripts/build.mjs` 使用 esbuild 产生：

| 目标 | 格式 | 说明 |
|---|---|---|
| `dist/main.js` | Node ESM | Electron Main；`electron`、`@xmldom/xmldom`、`jszip` external |
| `dist/preload.cjs` | Node CJS | package 为 `type: module`，因此 preload 必须保留 `.cjs` |
| `dist/renderer/app.js` | Browser ESM | 不含 Node API；静态 HTML/CSS 同步复制 |

External dependency 是跨 build 与 package 的显式契约：

- `electron` 由 packaged Electron runtime 提供，不能打进 app bundle。
- `@xmldom/xmldom` 与 `jszip` 不进 main bundle，必须保持 production dependencies，并由 electron-builder 放入 packaged ASAR 的 module resolution 范围。
- 修改 `external` 列表时，必须同步检查 `dependencies`、electron-builder files 规则、`resources/app.asar` 与 packaged startup smoke；否则开发态可运行，release 才会报 module not found。

### 9.2 Windows CI / electron-builder

M2 release target 是 Windows x64，Node baseline 为 22.12：

1. `npm ci`
2. `npm run check`（typecheck、deterministic tests、build）
3. `npm run audit:prod`（production dependencies，high severity gate）
4. `npm run package:dir`
5. 无 GUI smoke 检查 `Note Tools.exe`、`resources/app.asar`、Main / Preload / Renderer 产物、production dependencies，并拒绝 source maps 与未授权顶层文件

`electron-builder` 使用 `productName: Note Tools`、NSIS x64 target，输出固定到 `release/`。`package:dir` 生成 unpacked app 并读取 PE / ASAR 结构做 smoke，不启动 GUI；`package` 生成 installer。结构检查不能替代真正启动应用，因此发布前仍需人工打开 packaged executable，完成导入、保存与导出 smoke。

当前没有 code-signing certificate，installer 与 executable 都是 unsigned。SmartScreen 警告属于已知发布限制，不能把这些产物宣称为已签名正式发行版。

## 10. 已知风险与取舍

| 风险 | 应对 / 状态 |
|---|---|
| Kindle 转 KFX 丢 CSS background | 导出样式保留背景色并可继续增加下划线 fallback；KFX 转换不在 M2 保证范围 |
| 非 XML-compliant 的“脏 XHTML” | 严格解析失败即拒绝，不用 `text/html` 悄悄修复；代价是部分不规范书无法导入 |
| `XMLSerializer` 改变标签格式或实体形式 | 写盘前以剥离标记后的正文文本做零篡改断言；导出只改 stage |
| 重叠高亮 | ✅ **M3 已实现**（嵌套 span，见 §2.16）。当初担心的「静默错位」由允许相交的模糊测试守住：200 轮随机相交区间，每轮断言零篡改 + 每组区间与期望逐一相符。**已知局限**：被完全覆盖的重点在正文里点不到，需从右栏跳转或删除，且改不了它的批注 |
| abrupt process / OS kill | 原子文件保证已有数据不损坏；最后尚未 flush 的 reading position 可能丢失 |
| EPUBCheck 不在 runtime | deterministic fixture 在 release validation 用官方 5.3.0 校验；用户导出的任意脏书仍可能带原书既有 warning |
| Windows unsigned package | 仅用于开发/内部测试；正式分发前需 code signing 与发布流程 |
| Packaging toolchain audit | `npm audit` 当前报告 16 个 High，均来自 `electron-builder` 的 dev-only `brace-expansion` / `minimatch` 传递依赖；`npm run audit:prod` 为 0，漏洞节点与 dev tools 均不进入 `app.asar`。当前没有非破坏性自动修复，禁止用 `--force` 回退已验证的 builder；仅从可信源码打包并持续跟进上游更新 |
| 提问会把选中原文发出本机 | 这是 AI 功能的固有代价，不是缺陷：引文与问题会发给**用户自己配置的** endpoint。应用不内置任何默认 endpoint，未配置就不发请求；想完全离线可指向回环地址的本地推理服务 |
| 提示词注入 | system prompt 永不拼接书的内容，引文用 `<quote>` 标签围起来，已把影响面压到「这一轮回答可能被带偏」。**无法根除**；兜底是回答按纯文本渲染、链接不可点，且采纳成批注需要用户显式点击 |
| Linux 缺 keyring 时 API key 等价明文 | `safeStorage` 会回落到 `basic_text`。应用如实上报 `keyEncrypted: false` 并在设置页告警，不假装加密；Windows（DPAPI）与 macOS（Keychain）不受影响 |
| 模型可能编造 | 回答一键采纳后就成了书里的批注，且会随导出进入新 EPUB。system prompt 要求「不确定就说不确定」，但准确性不保证——采纳是用户的显式动作，批注也可随时编辑或删除 |
| 颜色分级靠视觉传达 | 色点与右栏均带中文色名（`aria-label` / 可访问名），选中态用形状而非仅靠颜色变化。色觉障碍用户以文字标签为准，不会漏掉分级 |
| 琥珀色下边框对比度 2.38:1 | 低于装饰门槛 3:1，是加颜色分级**之前**的历史值。新增三色均 ≥3:1。改琥珀会改变现有全部高亮的观感，属独立的视觉变更，未夹带在本次改动里 |
| 组内各段颜色不一致 | 跨元素高亮切成多段后理应同色；不一致说明 XHTML 被外部工具改过。重建时按第一段归并并发 warning，不静默吞掉 |
| 大型真书压测曾默认开启 | ✅ **已修**。`SAMPLE_EPUB` 曾在 7 个测试文件里各写死一份开发者本机的绝对路径当 fallback，于是「optional stress test」在那台机器上默认全开：一本 7.7 MB / 178 章的书被并发反复解包，Windows 文件系统争用造成大面积偶发失败（实测一次 14 条），真实回归被噪声淹没。现收敛到 `src/test/sample.ts` 一处，**只认环境变量、不设默认路径**，与本文档的 opt-in 定位一致 |
| 删书不可撤销 | 确认框写明书名与标注条数，且明确「无法恢复」。产品上已明确选择不做回收站——没有恢复 UI 的「回收站」只是骗人。想留底的路径是先导出 EPUB |
| 迟到写入复活已删目录 | `opened` 摘除同步且先于排队；反向测试钉住 `saveStore` 自带 mkdir 这一事实。见 §2.13 |

## 11. 里程碑

- **M0** ✅ 安全解包/打包、OCF 头部校验、正文零篡改断言与灵敏度测试。
- **M1** ✅ iframe 阅读器、跨元素高亮、批注、annotation index、持久化与事务写盘。
- **M2** ✅ 分组重点索引、EPUB 2 NCX / EPUB 3 nav、OPF/spine、可逆 EPUB 2 降级、幂等导出、Save Dialog、Windows packaging contract 与 EPUBCheck fixture validation。
- **M2.5** ✅ 选中原文问 AI：Anthropic / OpenAI 兼容双协议、SSE 流式回答、`safeStorage` 密钥存储、主进程独占网络出口、回答一键采纳为批注，以及 AI 信任边界的 runtime validation 与测试。
- **M3** 🔶 进行中。已完成：**颜色分级**（四色闭集、颜色写进 XHTML 并可从中重建、导出物与索引页同步带色、配色单一真相与实测对比度）、**摘录本**（从零建书、按章分页有目录、跟随原书 EPUB 版本、零重点拒绝导出）、**全局检索**（跨书搜标注、颜色筛选、NFKC 归一、截断如实上报）。**M3 的功能项至此全部完成。签名发布已移出本里程碑**（需要真实代码签名证书，不在当前范围内）。

## 12. 技术栈

| 层 | 选型 | 理由 |
|---|---|---|
| 桌面外壳 | Electron | Chromium 提供真实 DOM；Main 提供协议、Dialog、IPC 与本机文件边界 |
| Runtime | Node.js 22.12+ | 与 package engines 和 Windows CI baseline 一致 |
| 内容加载 | `nt://local/` + sandboxed iframe | 同源访问真实 XHTML，同时不使用不安全的 `file://` / `webSecurity: false` |
| 语言 | TypeScript strict | Main / preload / renderer / core 共享 wire types 与严格校验 |
| Build | esbuild | 分别输出 Main ESM、Preload CJS、Renderer ESM |
| Package | electron-builder / NSIS | Windows x64 installer 与 unpacked smoke artifact |
| ZIP / OCF | JSZip + 自有校验层 | 控制 entry 顺序、压缩方式、路径与解压预算 |
| XML | `@xmldom/xmldom` | Node 侧严格 XML DOM，与浏览器 DOM 算法共用接口 |
| AI 协议 | `@anthropic-ai/sdk` + 自写 OpenAI 兼容适配器 | Anthropic 走官方 SDK：`baseURL` 是它的一等选项，还白拿类型、错误类与流式 helper。OpenAI 兼容侧只用到 `/chat/completions` 一个端点，引第二个 SDK 得不偿失，自写 SSE 解析反而更可控 |
| 密钥存储 | Electron `safeStorage` | 直接用操作系统的 DPAPI / Keychain / libsecret，不自造加密；Linux 回落到明文时如实告警 |
| Test | Vitest | deterministic unit / integration / fixture tests |
| Spec validation | EPUBCheck 5.3.0（外部） | release fixture 规范验证，不进入 runtime dependency |

## 13. 大型真书 optional stress

仓库不提交大型、有版权的 EPUB。开发者可设置 `NOTE_TOOLS_SAMPLE_EPUB`，在 deterministic suite 之外启用 stress groups。

⚠ **开关只有 `src/test/sample.ts` 一处，且不设默认路径。** 曾经 7 个测试文件各自写死一份开发者本机的绝对路径当 fallback，于是「optional」在那台机器上默认全开——具体后果见 §10。往任何测试文件里重新加回 fallback，等于把那个坑再挖一遍。

这类样本主要验证：

- 只有 NCX 的 EPUB 2 路径，确保不假设存在 `nav.xhtml`。
- 大量 `<pre>` 与有语义的 whitespace，确保高亮与显示装饰不吃空格。
- 多章节指纹、annotation rebuild、OCF round-trip 与原书逐字节留存。
- 随机跨元素选区与重叠拒绝，持续检验零篡改“尺子”本身。

Stress 结果用于发现真实书籍的边界情况，但不能替代 deterministic fixtures：CI 必须在没有本地样本时仍完整、可重复地验证 M2 核心契约。
