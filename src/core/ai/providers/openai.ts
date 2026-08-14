/**
 * OpenAI 兼容端点适配器（DeepSeek / Kimi / Ollama / vLLM / OpenRouter…）。
 *
 * 手写而不是引第二个 SDK：只用到 `/chat/completions` 一个端点，引一整个 SDK
 * 得不偿失。线制格式与 Anthropic 差别很大——请求体、错误结构、流式分帧全不同，
 * 所以两套适配器**不共用请求构造**，只共用 `AiProvider` 接口与 SSE 行解析器。
 *
 * ⚠ 只在**主进程**运行。
 */

import { SseParser, readOpenAiDelta } from "../sse.js";
import { SYSTEM_PROMPT, buildUserMessage } from "../prompt.js";
import {
  MAX_ANSWER_TOKENS,
  type AiProvider,
  type AiSettings,
  type AskChunk,
  type AskInput,
} from "../types.js";

export const openAiProvider: AiProvider = {
  protocol: "openai",

  async *ask(
    settings: AiSettings,
    input: AskInput,
    signal: AbortSignal,
  ): AsyncGenerator<AskChunk, void, unknown> {
    const url = `${settings.baseUrl.replace(/\/+$/, "")}/chat/completions`;

    const response = await fetch(url, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${settings.apiKey}`,
      },
      body: JSON.stringify({
        model: settings.model,
        max_tokens: MAX_ANSWER_TOKENS,
        stream: true,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildUserMessage(input) },
        ],
      }),
    });

    if (!response.ok || !response.body) {
      yield { type: "error", message: await describeHttpError(response) };
      return;
    }

    // 多字节字符会被网络分片切成两半。交给 TextDecoder 的 stream 模式处理——
    // 自己拿 Buffer 拼接迟早把汉字劈成乱码。
    const decoder = new TextDecoder("utf-8");
    const parser = new SseParser();
    const reader = response.body.getReader();

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const event of parser.push(decoder.decode(value, { stream: true }))) {
          if (event.type === "done") {
            yield { type: "done" };
            return;
          }
          const text = readOpenAiDelta(event.data);
          if (text) yield { type: "text", text };
        }
      }
      // 有的服务端最后一帧不带换行，也不发 [DONE]
      for (const event of parser.flush()) {
        if (event.type === "data") {
          const text = readOpenAiDelta(event.data);
          if (text) yield { type: "text", text };
        }
      }
    } finally {
      reader.releaseLock();
    }

    yield { type: "done" };
  },
};

/**
 * 把 HTTP 错误翻成人话。
 *
 * **绝不把响应体原样往上抛**——有些网关会把请求头回显进错误里，那就把 API key
 * 写进日志了。只取状态码和一个可选的短消息，并截断长度。
 */
async function describeHttpError(response: Response): Promise<string> {
  const base = `请求失败（HTTP ${response.status}）`;
  if (response.status === 401 || response.status === 403) return `${base}：API key 无效或没有权限。`;
  if (response.status === 404) return `${base}：Base URL 或模型名不对。`;
  if (response.status === 429) return `${base}：触发限流，稍后再试。`;
  if (response.status >= 500) return `${base}：服务端错误，稍后再试。`;

  let detail = "";
  try {
    const body: unknown = await response.json();
    const message = (body as { error?: { message?: unknown } })?.error?.message;
    if (typeof message === "string") detail = `：${message.slice(0, 200)}`;
  } catch {
    // 响应体不是 JSON 或读取失败——不影响主流程，状态码已经够定位了
  }
  return base + detail;
}
