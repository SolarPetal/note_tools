/**
 * AI 问答的公共契约。
 *
 * ## 这一层为什么在 core/
 *
 * prompt 构造与 SSE 解析都是纯字符串逻辑，可以脱离 Electron 直接跑 Vitest，
 * 符合 DESIGN.md §2.5 的既有原则。真正碰网络的只有 provider 实现，
 * 而它们运行在**主进程**——渲染进程的 `connect-src 'none'` 一个字都不改。
 *
 * ## 信任模型
 *
 * 书里的文字是**不可信输入**（是别人写进 EPUB 的），因此：
 *   - 引文只进 user turn，绝不拼进 system prompt
 *   - 回答按纯文本渲染，不解析成 DOM，链接不可点
 *
 * 这是缓解不是根除——LLM 的输出本质不可信，所以不给它任何可执行面。
 */

/** 支持的协议。两套线制格式差别很大，不强行合并请求构造 */
export type AiProtocol = "anthropic" | "openai";

/**
 * Anthropic 协议下 API key 放哪个头。
 *
 * ## 为什么必须让用户选
 *
 * 官方 SDK 的两个选项发的是**不同的头**（`client.js` 的 `apiKeyAuth` /
 * `bearerAuth`）：
 *
 *   - `apiKey`   → `X-Api-Key: <key>`            —— Anthropic 官方端点要这个
 *   - `authToken` → `Authorization: Bearer <key>` —— 多数第三方中转站要这个
 *
 * 猜不出来：中转站的域名千奇百怪，没有可靠特征。猜错的症状是一句
 * `401 Invalid API key`——用户会以为 key 错了，可那个 key 在他的 CLI 里明明能用
 * （因为 CLI 配的是 `ANTHROPIC_AUTH_TOKEN`，走的正是 Bearer）。
 *
 * ⚠ 只对 Anthropic 协议有意义。OpenAI 兼容那条路径写死就是 `Authorization: Bearer`，
 * 没有第二种选择，把这个选项显示出来只会误导。
 */
export type AiAuthStyle = "x-api-key" | "bearer";

/** 闭集。runtime validation 只认这两个值 */
export const AI_AUTH_STYLES = ["x-api-key", "bearer"] as const;

/**
 * 默认认证方式 = 官方端点的方式。
 *
 * ⚠ 同时也是**旧配置的回落值**：加这个字段之前存的 `ai-settings.json` 没有它，
 * 而那时的行为恰恰就是只发 `X-Api-Key`。回落到它，老用户升级后行为逐字不变。
 */
export const DEFAULT_AI_AUTH_STYLE: AiAuthStyle = "x-api-key";

export function isAiAuthStyle(value: unknown): value is AiAuthStyle {
  return typeof value === "string" && (AI_AUTH_STYLES as readonly string[]).includes(value);
}

/** 主进程持有的完整设置。**apiKey 永远不过 IPC** */
export interface AiSettings {
  protocol: AiProtocol;
  /** 形如 https://api.anthropic.com，末尾不带斜杠 */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** key 放哪个头。仅 Anthropic 协议使用；OpenAI 兼容恒为 Bearer */
  authStyle: AiAuthStyle;
}

/**
 * 允许递到渲染进程的设置视图。
 *
 * 刻意**不含 apiKey，也不含完整 baseUrl**——只给 host。完整 URL 里可能夹带
 * userinfo 形式的凭据（`https://user:secret@host/`），这与现有
 * `readAllowedExternalUrl` 拒绝 username/password 的策略一致。
 */
export interface AiSettingsView {
  configured: boolean;
  protocol: AiProtocol;
  /**
   * 完整的 baseUrl，供设置页原样回填、编辑后原样存回。
   *
   * ⚠ 这里曾经**只给 host**，理由是「完整 URL 可能夹 `user:secret@host` 形式的
   * 凭据」。但那样设置页就没法无损回填：`https://api.deepseek.com/v1` 重开一次
   * 就变成 `https://api.deepseek.com`，`http://localhost:11434` 更是连 scheme
   * 都被改成 https——用户一保存，好好的配置就被写坏，而官方地址恰好没有路径，
   * 所以只有第三方端点会出问题，极难自查。
   *
   * 现在改为回传完整 URL，凭据风险由**两道**闸挡住：
   *   1. `isAllowedAiBaseUrl` 从来就拒绝任何 userinfo，写入路径进不来（有测试锁）
   *   2. 读取路径也重新校验，并在出口再剥一次 userinfo（防手工改过的配置文件）
   */
  baseUrl: string;
  /** 只有 host，没有 scheme / path / userinfo。给提示文案用，不用于回填 */
  baseUrlHost: string;
  model: string;
  /** key 放哪个头。设置页据此回填选择框 */
  authStyle: AiAuthStyle;
  /**
   * 密钥是否真的被操作系统加密存储。
   * Linux 上缺少 keyring 时 Electron 的 safeStorage 会回落到 basic_text，
   * 那等价于明文——必须如实告诉用户，而不是假装加密了。
   */
  keyEncrypted: boolean;
}

/** 一次提问的输入。引文与问题都来自用户/书，一律视为不可信 */
export interface AskInput {
  /** 书名，用于给模型一点上下文 */
  bookTitle: string;
  /** 章节标题 */
  chapterLabel: string;
  /** 用户选中的原文 */
  quote: string;
  /** 用户补充的问题；留空表示「解释这段」 */
  question: string;
}

/** 流式回包。主进程逐块推给渲染进程 */
export type AskChunk =
  | { type: "text"; text: string }
  | { type: "done" }
  | { type: "error"; message: string };

/** 两套协议实现同一个接口 */
export interface AiProvider {
  readonly protocol: AiProtocol;
  /**
   * 发起一次流式问答。
   *
   * @param signal 取消信号——用户关掉问答区或切章时要能立刻掐断
   */
  ask(
    settings: AiSettings,
    input: AskInput,
    signal: AbortSignal,
  ): AsyncGenerator<AskChunk, void, unknown>;
}

/** 单次回答的 token 上限。防止一次误操作打爆额度 */
export const MAX_ANSWER_TOKENS = 4096;

/** 引文截断长度。太长既费钱又会淹没问题本身 */
export const MAX_QUOTE_CHARS = 4000;

/** 用户问题的截断长度 */
export const MAX_QUESTION_CHARS = 1000;
