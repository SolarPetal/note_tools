/**
 * Anthropic 官方 SDK 适配器。
 *
 * 用官方 SDK 而不是手写 HTTP：`baseURL` 是它的一等选项，所以「用户自填 baseURL」
 * 这个需求天然满足，同时白拿完整类型、`Anthropic.RateLimitError` 这类错误类、
 * 自动重试与流式 helper。
 *
 * ⚠ 只在**主进程**运行。渲染进程永远发不出网络请求。
 */

import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_PROMPT, buildUserMessage } from "../prompt.js";
import {
  MAX_ANSWER_TOKENS,
  type AiProvider,
  type AiSettings,
  type AskChunk,
  type AskInput,
} from "../types.js";

/**
 * 兜底模型名。
 *
 * ⚠ **这不表示「模型可以不填」。** 保存设置时 `readAiSettingsSaveArgs` 强制要求
 * 非空模型名——两处口径必须一致，否则就是这样一个坑：provider 看着像有默认值，
 * 用户便留空直接保存，然后被一句「模型名无效」挡回来，而输入框那行灰色
 * placeholder 又长得很像已经填好了。
 *
 * 它只覆盖一种情况：`ai-settings.json` 被手工改过，model 成了空串——那条路径
 * 不经过校验器。有个能用的默认值，总好过拿空字符串去请求。
 */
export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-4-8";

export const anthropicProvider: AiProvider = {
  protocol: "anthropic",

  async *ask(
    settings: AiSettings,
    input: AskInput,
    signal: AbortSignal,
  ): AsyncGenerator<AskChunk, void, unknown> {
    // ⚠ 二选一，**绝不两个都传**。SDK 的 apiKeyAuth / bearerAuth 是独立判断的，
    // 两个都给就会把 `X-Api-Key` 和 `Authorization` 一起发出去，而有些网关看到
    // 冲突的认证头会直接拒——本来只错一处，反倒变成两处都不对。
    const auth = settings.authStyle === "bearer"
      ? { authToken: settings.apiKey } // → Authorization: Bearer <key>
      : { apiKey: settings.apiKey }; // → X-Api-Key: <key>

    const client = new Anthropic({
      ...auth,
      baseURL: settings.baseUrl || undefined, // 空串时用 SDK 默认
      maxRetries: 1, // 交互场景不要长时间静默重试
    });

    const model = settings.model || DEFAULT_ANTHROPIC_MODEL;
    const body = {
      model,
      max_tokens: MAX_ANSWER_TOKENS,
      // ⚠ 绝不传 temperature / top_p / budget_tokens——Opus 4.7+ 上会 400
      system: SYSTEM_PROMPT,
      messages: [{ role: "user" as const, content: buildUserMessage(input) }],
    };

    // 自适应思考能明显提升解释质量，但只有 4.6+ 支持。用户可以把 baseURL 指到
    // 任意代理、把模型名填成任意字符串，所以先带上、遇到相关 400 再退一步重试。
    try {
      yield* streamOnce(client, { ...body, thinking: { type: "adaptive" } }, signal);
      return;
    } catch (err) {
      if (!isThinkingUnsupported(err)) throw err;
    }
    yield* streamOnce(client, body, signal);
  },
};

async function* streamOnce(
  client: Anthropic,
  body: Anthropic.MessageCreateParamsStreaming | Record<string, unknown>,
  signal: AbortSignal,
): AsyncGenerator<AskChunk, void, unknown> {
  const stream = client.messages.stream(
    body as Anthropic.MessageCreateParamsStreaming,
    { signal },
  );

  for await (const event of stream) {
    if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
      yield { type: "text", text: event.delta.text };
    }
  }

  // 安全分类器可能拒答：HTTP 200 但 stop_reason 是 refusal，content 为空或只有半截。
  // 不检查的话用户只会看到一段空白，完全不知道发生了什么。
  const final = await stream.finalMessage();
  if (final.stop_reason === "refusal") {
    yield { type: "error", message: "模型拒绝回答这个请求。" };
    return;
  }
  yield { type: "done" };
}

/** 这个 400 是不是因为模型不支持 thinking 参数 */
function isThinkingUnsupported(err: unknown): boolean {
  if (!(err instanceof Anthropic.BadRequestError)) return false;
  return /thinking/i.test(err.message);
}
