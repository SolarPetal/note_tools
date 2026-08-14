/**
 * SSE（Server-Sent Events）行解析。
 *
 * 只有 OpenAI 兼容那条路用得上——Anthropic 官方 SDK 自己处理流式分帧。
 *
 * ## 为什么要单独抽出来
 *
 * 网络分片会切在任意位置：一个 `data:` 行可能被切成三段，一个 UTF-8 汉字可能
 * 被切成两半。写在请求逻辑里就没法用毒样本测，而这正是最容易出错的地方。
 *
 * ## 字节层面的责任划分
 *
 * 本模块只吃**已解码的字符串**。多字节字符跨分片的问题由调用方用
 * `new TextDecoder("utf-8")` 配 `{ stream: true }` 解决——那是 TextDecoder
 * 的本职，自己拿 Buffer 拼接迟早会把汉字劈成乱码。
 */

/** 一行 SSE 数据。`[DONE]` 会被识别成 done，不当作数据往下传 */
export type SseEvent = { type: "data"; data: string } | { type: "done" };

/**
 * 有状态的行解析器。
 *
 * 每次 `push(chunk)` 返回本次能完整解析出的事件；不完整的尾巴留在内部缓冲里，
 * 等下一个分片补齐。
 */
export class SseParser {
  private buffer = "";

  /** 喂入一个分片，返回本次解析出的完整事件 */
  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];

    // 只处理已经出现换行的部分，最后一段（可能不完整）留在缓冲里
    let newlineIndex: number;
    while ((newlineIndex = this.buffer.indexOf("\n")) >= 0) {
      const rawLine = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);

      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const event = parseLine(line);
      if (event) events.push(event);
    }

    return events;
  }

  /**
   * 流结束时调用，处理最后一行没有换行符收尾的情况。
   *
   * 有的服务端最后一帧不带换行，不处理就会丢掉最后一段回答。
   */
  flush(): SseEvent[] {
    const line = this.buffer;
    this.buffer = "";
    if (line.trim() === "") return [];
    const event = parseLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    return event ? [event] : [];
  }
}

function parseLine(line: string): SseEvent | null {
  // 空行是事件分隔符，注释行以 `:` 开头（心跳常用），都跳过
  if (line === "" || line.startsWith(":")) return null;
  if (!line.startsWith("data:")) return null; // event: / id: / retry: 一律忽略

  // `data:` 后按规范只吃掉一个可选空格，不要用 trim——
  // 回答文本可能以空格开头（比如代码缩进），trim 会把它吃掉
  let data = line.slice("data:".length);
  if (data.startsWith(" ")) data = data.slice(1);

  if (data === "[DONE]") return { type: "done" };
  return { type: "data", data };
}

/**
 * 从 OpenAI 兼容的 chunk JSON 里取出增量文本。
 *
 * 畸形 JSON 返回 `null` 而不是抛错——一帧坏了不该让整个回答中断，
 * 后面的帧往往还是好的。
 */
export function readOpenAiDelta(data: string): string | null {
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed !== "object" || parsed === null) return null;
    const choices = (parsed as { choices?: unknown }).choices;
    if (!Array.isArray(choices) || choices.length === 0) return null;
    const delta = (choices[0] as { delta?: unknown }).delta;
    if (typeof delta !== "object" || delta === null) return null;
    const content = (delta as { content?: unknown }).content;
    return typeof content === "string" ? content : null;
  } catch {
    return null;
  }
}
