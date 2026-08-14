/** AI 模块的公开入口。主进程只认这一层 */

export type {
  AiProtocol,
  AiAuthStyle,
  AiProvider,
  AiSettings,
  AiSettingsView,
  AskChunk,
  AskInput,
} from "./types.js";
export {
  MAX_ANSWER_TOKENS,
  MAX_QUESTION_CHARS,
  MAX_QUOTE_CHARS,
  AI_AUTH_STYLES,
  DEFAULT_AI_AUTH_STYLE,
  isAiAuthStyle,
} from "./types.js";
export { SYSTEM_PROMPT, buildUserMessage } from "./prompt.js";
export { SseParser, readOpenAiDelta, type SseEvent } from "./sse.js";
export { anthropicProvider, DEFAULT_ANTHROPIC_MODEL } from "./providers/anthropic.js";
export { openAiProvider } from "./providers/openai.js";

import type { AiProtocol, AiProvider } from "./types.js";
import { anthropicProvider } from "./providers/anthropic.js";
import { openAiProvider } from "./providers/openai.js";

export function providerFor(protocol: AiProtocol): AiProvider {
  return protocol === "anthropic" ? anthropicProvider : openAiProvider;
}

/**
 * 从完整 baseURL 里只取 host，供渲染进程显示。
 *
 * 完整 URL 可能夹带 `https://user:secret@host/` 形式的凭据，只给 host 就不会
 * 把它递过桥——与现有 `readAllowedExternalUrl` 拒绝 userinfo 的策略一致。
 */
export function baseUrlHostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "";
  }
}

/**
 * 剥掉 URL 里的 userinfo，其余原样保留。
 *
 * 出口侧的兜底：`isAllowedAiBaseUrl` 已经在写入路径上拒绝了任何带凭据的 URL，
 * 但 `ai-settings.json` 是一个用户可以手工编辑的普通文件。往渲染进程递之前
 * 再剥一次，凭据就没有任何一条路径能离开主进程。
 *
 * 解析不了的字符串原样返回——这一步不负责判断合法性，那是 `isAllowedAiBaseUrl`
 * 的职责，各管一段。
 */
export function stripUrlCredentials(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    if (url.username === "" && url.password === "") return baseUrl;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return baseUrl;
  }
}
