/**
 * AI 问答的主进程服务。
 *
 * ## 为什么在主进程
 *
 * 渲染进程的 CSP 写着 `connect-src 'none'`，它发不出任何网络请求——这是这个
 * 项目的安全基线，不改。所以网络调用全部在这里发生，渲染进程只发一条 IPC、
 * 收流式回包，**API key 一次都不进渲染进程**。
 *
 * ## 限流
 *
 * 同一时刻只允许一个在飞请求。不是为了性能，是为了防止一次误操作（连点、
 * 循环触发）把用户的额度打爆——这跟 book mutex 防并发写盘是同一个思路。
 */

import type { WebContents } from "electron";
import { providerFor, type AiSettings, type AskChunk, type AskInput } from "../core/ai/index.js";
import { describeMainError, redactSecrets } from "./public-error.js";

/** 在飞的请求。同一时刻至多一个 */
let inFlight: { controller: AbortController; contentsId: number } | null = null;

export function cancelAiRequest(): void {
  inFlight?.controller.abort();
  inFlight = null;
}

/** 窗口销毁时清掉，避免往已死的 webContents 推包 */
export function cancelAiForContents(contentsId: number): void {
  if (inFlight?.contentsId === contentsId) cancelAiRequest();
}

export interface AskOptions {
  settings: AiSettings;
  input: AskInput;
  /** 推流目标。每块回答走 `ai:chunk` 单向推给渲染进程 */
  sender: WebContents;
  requestId: string;
}

/**
 * 发起一次流式问答，逐块推给渲染进程。
 *
 * 不抛错——所有失败都变成一个 `error` chunk 推过去，这样渲染侧只需要处理一种
 * 形态。抛出去的话还得在 IPC 层再包一次，反而容易漏。
 */
export async function runAiAsk(options: AskOptions): Promise<void> {
  cancelAiRequest(); // 新请求顶掉旧的

  const controller = new AbortController();
  inFlight = { controller, contentsId: options.sender.id };
  const { sender, requestId } = options;

  const push = (chunk: AskChunk): void => {
    // 窗口可能在回答途中被关掉
    if (sender.isDestroyed()) return;

    // ⚠ error chunk 的 message 可能来自网关。provider 是 `yield` 出错误而不是
    // `throw`，那条路径不经过下面的 catch，也就绕开了 describeMainError 的脱敏——
    // 而 OpenAI 兼容适配器会把网关返回的 error.message 截 200 字拼进去。
    // 在**唯一的出口**上统一过一道，比要求每个 provider 各自记得脱敏可靠。
    const safe: AskChunk = chunk.type === "error"
      ? { type: "error", message: redactSecrets(chunk.message) }
      : chunk;
    sender.send("ai:chunk", requestId, safe);
  };

  try {
    const provider = providerFor(options.settings.protocol);
    for await (const chunk of provider.ask(options.settings, options.input, controller.signal)) {
      if (controller.signal.aborted) return;
      push(chunk);
      if (chunk.type === "done" || chunk.type === "error") return;
    }
    push({ type: "done" });
  } catch (err) {
    if (controller.signal.aborted) return; // 用户主动取消，不算错误
    // ⚠ 详细信息只进主进程日志，且经过凭据脱敏；渲染进程只拿到一句人话。
    console.error(`[ai:ask] ${describeMainError(err)}`);
    push({ type: "error", message: publicAiError(err) });
  } finally {
    if (inFlight?.controller === controller) inFlight = null;
  }
}

/**
 * 把异常翻成不含任何凭据或路径的一句话。
 *
 * 绝不把原始 message 直接递过去——SDK 的错误里可能带请求头，网关的错误里可能
 * 回显 Authorization。
 */
function publicAiError(err: unknown): string {
  const status = (err as { status?: unknown })?.status;
  if (typeof status === "number") {
    // ⚠ 401/403 有**两种**完全不同的成因，说成一句话会把人引向错误的方向：
    // key 真错了，或者 key 对但放错了头（中转站多数要 Bearer，官方要 X-Api-Key）。
    // 后者的症状极具迷惑性——同一个 key 在用户的 CLI 里明明能用。
    if (status === 401 || status === 403) {
      return "API key 无效，或认证方式不对（中转站通常要选 Authorization: Bearer）。";
    }
    if (status === 404) return "Base URL 或模型名不对。";
    if (status === 429) return "触发限流，稍后再试。";
    if (status >= 500) return "服务端错误，稍后再试。";
    return `请求失败（HTTP ${status}）。`;
  }
  const name = (err as { name?: unknown })?.name;
  if (name === "AbortError") return "已取消。";
  return "请求失败，请检查网络与设置。";
}
