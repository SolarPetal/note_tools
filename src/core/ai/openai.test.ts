/**
 * OpenAI 兼容适配器 —— 拿本机 mock 服务跑真实的 HTTP 往返。
 *
 * ## 为什么能这么测
 *
 * `isAllowedAiBaseUrl` 明确放行**指向本机的 http**（那条例外本来是给 Ollama /
 * vLLM 准备的）。于是可以起一个 `127.0.0.1` 上的 mock 服务，把整条路真跑一遍：
 * URL 拼接、请求头、请求体形状、SSE 流式分片、HTTP 错误码映射——全部覆盖，
 * 不碰任何真实凭据、不出网卡，CI 里也能跑。
 *
 * 这补的是一块真实的空白：Anthropic 那条路有官方 SDK 兜着，OpenAI 兼容这条是
 * 手写的 fetch + 手写的 SSE 解析，此前**一次真实往返都没跑过**。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { openAiProvider } from "./providers/openai.js";
import { SYSTEM_PROMPT } from "./prompt.js";
import type { AiSettings, AskChunk, AskInput } from "./types.js";

const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

interface Captured {
  method: string;
  url: string;
  headers: NodeJS.Dict<string | string[]>;
  body: string;
}

type Handler = (req: IncomingMessage, res: ServerResponse, captured: Captured) => void;

/** 起一个本机 mock 服务，返回它的 origin 与「最后一次收到的请求」 */
async function mockEndpoint(handler: Handler): Promise<{ origin: string; seen: Captured[] }> {
  const seen: Captured[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const captured: Captured = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      seen.push(captured);
      handler(req, res, captured);
    });
  });
  servers.push(server);

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("mock 服务没拿到端口");
  return { origin: `http://127.0.0.1:${address.port}`, seen };
}

/** 逐块写 SSE，模拟真实网络分片 */
function writeSse(res: ServerResponse, frames: readonly string[]): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const frame of frames) res.write(frame);
  res.end();
}

const sseText = (content: string): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

const INPUT: AskInput = {
  bookTitle: "Java并发编程的艺术",
  chapterLabel: "1.1.1 多线程一定快吗",
  quote: "机密原文片段",
  question: "这段在讲什么",
};

function settingsFor(baseUrl: string): AiSettings {
  return {
    protocol: "openai",
    baseUrl,
    apiKey: "sk-test-abcdefghijklmnop",
    model: "deepseek-chat",
    authStyle: "bearer",
  };
}

async function collect(settings: AiSettings): Promise<AskChunk[]> {
  const out: AskChunk[] = [];
  const controller = new AbortController();
  for await (const chunk of openAiProvider.ask(settings, INPUT, controller.signal)) {
    out.push(chunk);
  }
  return out;
}

const textOf = (chunks: readonly AskChunk[]): string =>
  chunks.filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("");

// ---------------------------------------------------------------------------

describe("OpenAI 兼容适配器 —— 请求构造", () => {
  it("★ URL 拼在 baseUrl 后面，尾部斜杠不会拼出双斜杠", async () => {
    for (const [baseSuffix, expected] of [
      ["/v1", "/v1/chat/completions"],
      ["/v1/", "/v1/chat/completions"],
      ["/v1///", "/v1/chat/completions"],
      ["", "/chat/completions"],
    ] as const) {
      const { origin, seen } = await mockEndpoint((_req, res) => {
        writeSse(res, [sseText("ok"), "data: [DONE]\n\n"]);
      });
      await collect(settingsFor(`${origin}${baseSuffix}`));
      expect(seen[0]!.url, `baseUrl 后缀 "${baseSuffix}"`).toBe(expected);
    }
  });

  it("★ 认证走 Authorization: Bearer——这条路没有第二种选择", async () => {
    const { origin, seen } = await mockEndpoint((_req, res) => {
      writeSse(res, ["data: [DONE]\n\n"]);
    });
    await collect(settingsFor(`${origin}/v1`));

    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.headers.authorization).toBe("Bearer sk-test-abcdefghijklmnop");
    expect(String(seen[0]!.headers["content-type"])).toContain("application/json");
  });

  it("★ 请求体：流式开启、模型透传、system prompt 里不含书的内容", async () => {
    const { origin, seen } = await mockEndpoint((_req, res) => {
      writeSse(res, ["data: [DONE]\n\n"]);
    });
    await collect(settingsFor(`${origin}/v1`));

    const body = JSON.parse(seen[0]!.body) as {
      model: string;
      stream: boolean;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.model).toBe("deepseek-chat");
    expect(body.stream).toBe(true);
    expect(body.messages.map((m) => m.role)).toEqual(["system", "user"]);

    // 与 prompt.ts 那条不变量同源：书的内容只进 user turn
    expect(body.messages[0]!.content).toBe(SYSTEM_PROMPT);
    expect(body.messages[0]!.content).not.toContain("机密原文片段");
    expect(body.messages[1]!.content).toContain("机密原文片段");
  });
});

describe("OpenAI 兼容适配器 —— 流式回答", () => {
  it("★ 分帧到达的文本按序拼回，[DONE] 收尾", async () => {
    const { origin } = await mockEndpoint((_req, res) => {
      writeSse(res, [sseText("你好"), sseText("，世界"), sseText("！"), "data: [DONE]\n\n"]);
    });
    const chunks = await collect(settingsFor(`${origin}/v1`));

    expect(textOf(chunks)).toBe("你好，世界！");
    expect(chunks[chunks.length - 1]).toEqual({ type: "done" });
    expect(chunks.filter((c) => c.type === "done")).toHaveLength(1);
  });

  it("★ 一个 SSE 帧被 TCP 切成两半也不能丢字", async () => {
    const whole = sseText("汉字😀emoji");
    const cut = Math.floor(whole.length / 2);
    const { origin } = await mockEndpoint((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(whole.slice(0, cut));
      // 让两次 write 落在不同的 TCP 分片里
      setTimeout(() => {
        res.write(whole.slice(cut));
        res.write("data: [DONE]\n\n");
        res.end();
      }, 15);
    });

    expect(textOf(await collect(settingsFor(`${origin}/v1`)))).toBe("汉字😀emoji");
  });

  it("服务端不发 [DONE] 也能正常收尾（有的网关就这样）", async () => {
    const { origin } = await mockEndpoint((_req, res) => {
      writeSse(res, [sseText("没有 DONE")]);
    });
    const chunks = await collect(settingsFor(`${origin}/v1`));

    expect(textOf(chunks)).toBe("没有 DONE");
    expect(chunks[chunks.length - 1]).toEqual({ type: "done" });
  });

  it("最后一帧没有换行收尾也不丢", async () => {
    const { origin } = await mockEndpoint((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sseText("前"));
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "尾" } }] })}`);
      res.end();
    });
    expect(textOf(await collect(settingsFor(`${origin}/v1`)))).toBe("前尾");
  });

  it("畸形帧不中断整个流", async () => {
    const { origin } = await mockEndpoint((_req, res) => {
      writeSse(res, [sseText("前"), "data: {不是合法JSON\n\n", sseText("后"), "data: [DONE]\n\n"]);
    });
    expect(textOf(await collect(settingsFor(`${origin}/v1`)))).toBe("前后");
  });
});

describe("OpenAI 兼容适配器 —— HTTP 错误", () => {
  const errorOf = (chunks: readonly AskChunk[]): string => {
    const err = chunks.find((c): c is { type: "error"; message: string } => c.type === "error");
    expect(err, "预期拿到一个 error chunk").toBeDefined();
    return err!.message;
  };

  it.each([
    [401, "API key"],
    [403, "API key"],
    [404, "Base URL"],
    [429, "限流"],
    [500, "服务端"],
  ])("HTTP %i 翻成能看懂的话", async (status, keyword) => {
    const { origin } = await mockEndpoint((_req, res) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "upstream said no" } }));
    });
    const message = errorOf(await collect(settingsFor(`${origin}/v1`)));
    expect(message).toContain(String(status));
    expect(message).toContain(keyword);
  });

  it("400 会带上网关给的短消息（那是定位问题的关键线索）", async () => {
    const { origin } = await mockEndpoint((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "model not found: deepseek-chat" } }));
    });
    const message = errorOf(await collect(settingsFor(`${origin}/v1`)));
    expect(message).toContain("400");
    expect(message).toContain("model not found");
  });

  it("响应体不是 JSON 时只报状态码，不炸", async () => {
    const { origin } = await mockEndpoint((_req, res) => {
      res.writeHead(400, { "content-type": "text/html" });
      res.end("<html>502 Bad Gateway</html>");
    });
    expect(errorOf(await collect(settingsFor(`${origin}/v1`)))).toContain("400");
  });

  it("网关回显的超长文本会被截断", async () => {
    const { origin } = await mockEndpoint((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "x".repeat(5000) } }));
    });
    expect(errorOf(await collect(settingsFor(`${origin}/v1`))).length).toBeLessThan(300);
  });
});
