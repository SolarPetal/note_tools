# note-tools

EPUB 边读边划重点、写批注。标注会直接写进工作副本的 XHTML，读完可导出为一本带「我的重点」索引的新 EPUB。重点支持四色分级，选中原文还能直接问 AI，回答一键采纳成批注。

> 状态：**M2 已完成**，其后追加 **M2.5 AI 问答** 与 **M3 颜色分级**——可阅读、划重点（四色）、写批注、问 AI、持久化，并导出兼容 EPUB 2 / EPUB 3 的新书。

## 快速开始

需要 Windows 与 Node.js 22.12+。在 PowerShell 中，国内网络建议先设置 Electron mirror；它必须位于 `npm install` **之前**，因为 Electron binary 会在安装阶段下载：

```powershell
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
npm install
npm start
```

常用命令：

```powershell
npm run check        # typecheck + tests + build
npm run audit:prod   # production dependencies，high severity gate
npm test             # 运行 Vitest
npm run typecheck    # TypeScript strict 校验
npm run watch        # 增量构建
npm run probe -- "D:\Books\sample.epub"  # 体检 EPUB 版本、结构与标签分布
```

## 怎么用

1. 启动后落在**书架**：每本书显示阅读进度、标注数与最近阅读时间。同一本书的不同版本会堆成一张卡片，点「另有 N 个版本」展开。卡片右上角的 ✕ 可以删除这本书。顶部的搜索框可以跨书找自己划过的重点。
2. 点一本书进入阅读，顶栏「← 书架」可返回；左栏是目录，包含重点的章节会显示 ●。
3. 在正文里选中文字，选区旁会浮出「✒ 标记重点」、四个色点和「✨ 问 AI」，点一下即完成高亮——不打断阅读。
4. 想写批注就点那段高亮，弹窗里输入；`Ctrl+Enter` 保存，`Esc` 取消。清空内容再保存即删除批注。弹窗里也能改这处重点的颜色，颜色与批注一起保存。

**重点可以重叠**：在已划的句子里再划一个短语，两处会各自独立存在，叠加区显示两条色带。最多叠 4 层。

> ⚠ 点重叠区域编辑的是**最内层**那处。如果一处重点被另一处**完全**盖住，它在正文里就点不到了——请从右栏操作（仍可跳转、可删除，但改不了它的批注）。
5. 右栏汇总全书重点，每条左侧有色条标出分级；点击可跳回原文，点 ✕ 可删除。
6. 点「导出 EPUB…」，选择保存位置。完成后会显示导出的重点数量；若某章标注无法恢复，会明确显示 warnings。
7. 点「导出摘录本…」则只导出重点本身——见下文。

导出按钮在书尚未打开或导出进行中时会禁用。取消 Save Dialog 不会写文件，也不会改变当前阅读状态。

全部流程都可以**纯键盘完成**：Tab 在书架卡片、目录、重点列表间移动，Enter 激活；正文里 Shift + 方向键选中即可划重点。系统开启「减少动态效果」时过渡与平滑滚动会自动关闭。

## 颜色分级

四种颜色：**琥珀**（默认）、**粉红**、**天蓝**、**薄荷**。

- 划重点时直接点色点，就是一次点击，不比划普通重点多一步。
- 点「✒ 标记重点」仍是琥珀色，且**不写任何颜色标记**——跟加这个功能之前一模一样。
- 改色：点那段高亮，在弹窗里选另一个颜色，跟批注一起保存。
- 颜色的含义由你自己定，应用不替你规定「蓝色=存疑」。

颜色**直接写进书里**（`<span class="nt-hl nt-hl-sky">`），所以它会跟着导出进新 EPUB，在别的阅读器里也看得见；`index.json` 删掉重开也能从书本身重建出来。

> 颜色不是唯一的信息通道：色点与右栏的每条重点都带着中文色名，屏幕阅读器能读到，色觉障碍用户不会漏掉分级。

## 问 AI

先在顶栏「AI 设置」里填协议、Base URL、API Key 和模型——不填就不会发出任何请求，应用不内置默认 endpoint。

- **Anthropic**：Base URL 留 `https://api.anthropic.com`，模型如 `claude-opus-4-8`。
- **⚠ 认证方式**（只有 Anthropic 协议需要选）：官方端点选 `X-Api-Key`；**第三方中转站多数要选 `Authorization: Bearer`**。
  判断方法：看你 CLI 里配的是哪个环境变量——`ANTHROPIC_AUTH_TOKEN` 对应 Bearer，`ANTHROPIC_API_KEY` 对应 X-Api-Key。
  选错的症状是 `401`，而同一个 key 在你的 CLI 里明明能用。
- **OpenAI 兼容**（DeepSeek / Kimi / OpenRouter / Ollama / vLLM…）：填对方的 `/v1` 前缀，只用到 `/chat/completions`。
- Base URL 必须是 **https**；唯一例外是指向本机的 http（`http://localhost:11434` 这类本地推理），因为回环流量不出网卡。带 `user:pass@` 的 URL 一律拒绝。
- API Key 输入框留空表示**不改动**已保存的密钥；「清除配置」会连密钥一起删掉。

配好之后，选中原文点「✨ 问 AI」，右栏会流式吐出回答。可以在输入框继续追问（回车发送），满意就点「采纳为批注」——回答会变成这段原文的批注，跟手写的批注完全一样，导出时一并进入新 EPUB。

> ⚠ 提问会把**选中的那段原文**发给你自己配置的 endpoint。想完全离线，就把 Base URL 指向本机的推理服务。
> 模型可能编造；采纳是显式动作，采纳后的批注随时可以改或删。

## 导出的 EPUB 包含什么

- 按章节分组的 `note-tools/highlights.xhtml` 重点索引页。
- 高亮、批注和索引页使用的 `note-tools/nt-notes.css`。
- 完整的 OPF `<manifest>` / `<spine>` 登记。
- EPUB 3 的 `nav.xhtml` TOC 条目，或 EPUB 2 的 NCX `navPoint`。
- 指向正文 anchor 的普通链接；即使阅读器不支持 popup footnote，也能跳转。

整个导出在临时 stage 中完成，当前 `workspace/` 和保命用的 `original.epub` 都不会被改写；最终 EPUB 以同目录 candidate + rename 的方式提交到用户选择的位置。

## 摘录本

「导出 EPUB…」给的是**整本书加一页索引**；想只带走自己划的东西，用「导出摘录本…」。

它是**一本新书**，不含任何原文：

- 原书每有重点的一章 = 摘录本里的一章，**目录能直接跳**。
- 章节顺序跟着原书 spine 走，不是你标注的先后。
- 每条引文带着它的颜色；写过批注的接在引文下面。
- EPUB 版本**跟随原书**——你的书是 EPUB 2，摘录本也是 EPUB 2，免得换个格式反而打不开。

一处重点都没有时会明确拒绝，而不是给你一本空书（EPUB 规范也不允许空 spine）。摘录本是只读产物，不建议再导入回书库——它的内容指纹与原书不同，会被当成另一本书。

## 搜自己的重点

书架顶部的搜索框跨全部书查你**划过的重点和写过的批注**，点结果直接跳回原文。旁边的四个色点可以按颜色筛。

> ⚠ 它**不搜书的正文**。这是刻意的：全文检索是 [DESIGN.md](DESIGN.md) 里明确的非目标。
>
> 也是成本决定的——标注全在 `index.json` 里（一本几 KB），正文要把每章 XHTML 都拆开（实测两本书 377 章 / 19.5 MB，还随书量线性涨）。真要做全库全文，得先有持久化倒排索引，那是另一个量级的工程。

几个细节：

- 只匹配**引文本身与批注**，不匹配引文前后的上下文——否则你会搜到自己根本没标过的段落。
- 大小写、全角半角都能对上（`ＶＯＬＡＴＩＬＥ` 搜得到 `volatile`）。
- 检索词按纯文本处理，`.*`、`[a-z]` 就是这几个字符，不会当通配。
- 结果多于 200 条时会明说「显示前 200 条，共 M 条」，不会悄悄截断。

## 它跟别的阅读器有什么不同

标注不是只存在某个私有数据库里，而是直接成为书的一部分：

```html
<p>栈帧的建立与销毁由<span class="nt-hl" id="hl-042">调用者和被调用者共同完成</span><a
   epub:type="noteref" href="#note-042" class="nt-ref"><sup>✎</sup></a>，因此……</p>

<aside epub:type="footnote" id="note-042" class="nt-note">
  <p>这里和 x86-64 的 red zone 有关，回头查 §3.7.4</p>
</aside>
```

于是：持久化不依赖坐标重定位，导出时也不需要把外部数据库重新“贴”回正文。代价是删除、修改标注必须谨慎操作 DOM；项目用事务和正文零篡改断言守住这条边界。

设计取舍与理由见 [DESIGN.md](DESIGN.md)。

## 安全与数据护栏

- 写盘前剥离所有 `nt-*` 标记，正文纯文本必须与改动前逐字相同；否则拒绝保存并撤销 UI 高亮。
- `original.epub` 永不原地修改，所有阅读标注只写 `workspace/`。
- Imported EPUB 运行在禁用脚本的 sandboxed iframe 中；Renderer 没有 Node.js 权限。
- Renderer 只拿到 `bookId` 和 EPUB 包内相对路径。书库、导入文件和导出文件的绝对路径只存在于 Main。
- IPC 只接受应用主页面，参数均做 runtime validation；Main 的内部错误会映射成不含本机路径的 public error。
- ZIP entry 会检查路径穿越、大小写/Unicode 碰撞和解压大小上限；导出还会拒绝含 symlink / junction 的 workspace。
- **AI API key 一次都不进 Renderer**：网络调用只在 Main 发生（Renderer 的 CSP 是 `connect-src 'none'`），key 经 `safeStorage` 加密落盘，递给 Renderer 的设置里既没有 key，也没有完整 baseUrl——只有 host。⚠ Linux 缺 keyring 时 `safeStorage` 会回落到明文，设置页会明确告警，不假装加密。
- 书的内容永不进 system prompt；引文与问题走 user turn 并用标签围起来，把提示词注入的影响面限制在这一轮回答。
- 模型回答按**纯文本**渲染（`textContent`，不解析 DOM），采纳成批注时走 `createTextNode`，因此既没有 HTML 注入面，也不破坏正文零篡改断言。
- AI 同时只允许一个在飞请求，新请求顶掉旧的；错误信息经凭据脱敏后才给 Renderer，避免网关回显的 `Authorization` 漏出去。

## 测试

默认测试使用仓库内生成的 deterministic fixtures，覆盖 **560+** 个用例：OCF、package path、OPF/TOC、DOM 高亮、重叠嵌套与允许相交的模糊测试、颜色分级往返、摘录本结构自洽、跨书检索命中面与截断上报、标注重建、事务回滚、删书路径越界防护、IPC 信任边界、AI baseUrl allowlist 与参数校验、SSE 分片与毒样本，以及 EPUB 2/3 导出幂等性。

大型真书只作为 optional stress test，不进入仓库，也不是 CI 的前置条件。**默认关闭**——路径只认环境变量，代码里没有任何默认值（`src/test/sample.ts`）。需要时在 PowerShell 指定一本本地 EPUB：

```powershell
$env:NOTE_TOOLS_SAMPLE_EPUB="D:\Books\large-sample.epub"
npm test
Remove-Item Env:NOTE_TOOLS_SAMPLE_EPUB
```

> 这里曾经写死过一个开发者本机的绝对路径当 fallback，于是「optional」在那台机器上默认全开：一本 7.7 MB / 178 章的书被 7 个测试文件并发反复解包，Windows 上文件系统争用造成大面积偶发失败（实测一次 14 条）。绿了不敢信、红了分不清，比没有这些测试更糟。现在开关只有一处。

M2 的 EPUB 2 / EPUB 3 deterministic export fixtures 已由官方 **EPUBCheck 5.3.0** 验证为 **0 fatal / 0 error / 0 warning / 0 info**。应用 runtime 不捆绑 Java，也不会在每次导出时自动执行 EPUBCheck；它属于外部 release validation 工具。

⚠ 摘录本是新增的导出路径，其 deterministic fixture **尚未过 EPUBCheck**——发布前应与 M2 导出物同等对待，补一次外部校验。

## Windows 打包

提交或发布前先跑完整检查，再生成 unpacked app 或 NSIS installer：

```powershell
npm run check
npm run package:dir   # release/win-unpacked/，并执行只读 ASAR smoke
npm run package       # release/ 下的 Windows x64 NSIS installer
```

关键产物：

```text
release/
  win-unpacked/
    Note Tools.exe
    resources/app.asar
  *.exe               # NSIS installer；文件名由 electron-builder 生成
```

当前产物**未做 Windows code signing**，SmartScreen 可能显示未知发布者警告；它适合本地验证和内部测试，不应被描述为已签名的正式发行版。

当前仍使用 Electron 默认图标，且 `package.json` 尚未填写 `author`；正式对外发布前还需要补齐品牌资源与发布者 metadata。

## 目录

```text
src/
  core/                         纯 Node/DOM，不依赖 Electron
    epub/ocf.ts                 安全解包、OCF 打包与字节级头部校验
    epub/paths.ts               EPUB package path 校验与跨平台碰撞防护
    epub/integrity.ts           正文零篡改断言
    epub/opf.ts / toc.ts        OPF、EPUB 3 nav、EPUB 2 NCX
    annotate/                   高亮、批注、可重建 annotation index
    annotate/palette.ts         四色配色的单一真相（阅读器与导出物共用，附实测对比度）    book/fingerprint.ts         内容指纹：不信 dc:identifier，也不用文件字节 hash
    library/library.ts          导入事务、书库布局、reading state
    codehl/                     代码高亮：语言识别（打分制）/ 排版策略 / 各语言 tokenizer
    ai/                         AI 问答：固定 system prompt、Anthropic / OpenAI 兼容双适配器、SSE 解析
    export/export.ts            stage、索引/CSS 生成、EPUB 2/3 分流、atomic pack
    export/excerpt.ts           摘录本：从零建一本只含重点的新 EPUB，按章分页
    export/shared.ts            两条导出路径共用的安全闸与 TOC 标题提取
    export/package.ts           OPF / spine / TOC 幂等 upsert
    search/annotations.ts       跨书检索标注（只搜引文与批注，不搜正文）
  main/
    index.ts                    Electron protocol、trusted IPC、close handshake
    chapter-save.ts             章节 + index 事务与 rollback
    book-mutex.ts               同一本书的保存/状态/导出串行化
    ai-service.ts               流式问答、单请求限流、错误公开边界（网络出口只在这里）
    ai-settings.ts              safeStorage 加密的密钥存储；密钥永不过桥
    menu.ts                     应用菜单（macOS 的复制粘贴快捷键靠它）
    mime.ts                     MIME 判定；`.html` 在本项目有两种用途，单测钉住
    public-error.ts             Main log 与 Renderer public error 边界
  preload/index.ts              contextBridge 唯一入口
  renderer/                     书架页 + 三栏阅读 UI、选区捕获、导航与写入跟踪
    codeblock.ts                代码块 DOM 装饰/卸妆（语言逻辑在 core/codehl）
  shared/ipc.ts                 wire contracts 与 runtime validation
  test/fixtures/epub.ts         deterministic EPUB 2/3 fixtures
  test/sample.ts                大型真书压测的开关；只认环境变量，不设默认路径
scripts/build.mjs               main/preload/renderer 三目标构建
scripts/probe.mjs               体检 EPUB 版本、结构与标签分布
scripts/probe-code.mjs          体检 <pre> 代码块与排版
scripts/verify-package.mjs      打包产物的只读 ASAR smoke
```

## 数据放哪

`%APPDATA%/note-tools/books/<bookId>/`

```text
original.epub        原书，只读
workspace/           解包副本，标记写这里
index.json           标注索引；冗余，可从 workspace 重建
reading-state.json   当前章节与滚动位置
```

`bookId` 是内容指纹，不是文件名，也不信任 `dc:identifier`。同一本书改名后重新导入，仍会复用已有 workspace。

书架的进度与标注数全部从这两个 JSON 直取——`index.json` 里的 `book.spineCount` 就是进度分母，不需要打开书、也不需要新增存储格式。

### 删除

书架卡片右上角的 ✕ 会把整个 `<bookId>/` 目录删掉——**包括 `workspace/` 里烧在 XHTML 上的全部高亮与批注**。确认框会写明书名和标注条数；这一步不可撤销，也没有回收站。想留底就先「导出 EPUB…」。

实现上是先把目录原子改名成 `.trash-*` 再清理：改名那一刻书就从书架消失了（它不再有 `index.json`，名字也过不了 `bookId` 校验），后续清理即使被 Windows 的文件句柄挡住，也只是占点磁盘，下次启动会自动收走。同一次清扫顺带清掉导入中途崩溃留下的 `.import-*`。
