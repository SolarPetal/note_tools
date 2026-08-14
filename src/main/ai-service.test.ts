/**
 * AI 服务层测试：整条链跑到底。
 *
 * `ai-service.ts` 对 Electron 只有 `import type`，`public-error.ts` 零 import——
 * 所以 `runAiAsk` 可以在纯 Node 里拿一个假的 sender 跑通，连同它下面的
 * provider 与真实 HTTP 往返（本机 mock 服务）。
 *
 * 这一组的重点是**出口脱敏**：provider 是 `yield` 出错误而不是 `throw`，
 * 那条路径不经过 catch，也就绕开了 `describeMainError`。而 OpenAI 兼容适配器
 * 会把网关返回的 `error.message` 截 200 字拼进去——有些网关会把整个请求
 * （含 `Authorization`）原样回显在错误里。
 */

import { createServer, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { runAiAsk, cancelAiRequest } from "./ai-service.js";
import { redactSecrets } from "./public-error.js";
import type { AiSettings, AskChunk, AskInput } from "../core/ai/index.js";

const servers: Server[] = [];

afterEach(async () => {
  cancelAiRequest();
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** 假的 WebContents：只需要 runAiAsk 用到的那两个成员 */
function fakeSender(): { sender: never; sent: Array<{ requestId: string; chunk: AskChunk }> } {
  const sent: Array<{ requestId: string; chunk: AskChunk }> = [];
  const sender = {
    id: 1,
    isDestroyed: () => false,
    send: (_channel: string, requestId: string, chunk: AskChunk) => {
      sent.push({ requestId, chunk });
    },
  };
  return { sender: sender as never, sent };
}

async function mockEndpoint(handler: (res: ServerResponse) => void): Promise<string> {
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => handler(res));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("mock 服务没拿到端口");
  return `http://127.0.0.1:${address.port}`;
}

const INPUT: AskInput = {
  bookTitle: "测试书",
  chapterLabel: "第一章",
  quote: "一段原文",
  question: "这段在讲什么",
};

const settingsFor = (baseUrl: string): AiSettings => ({
  protocol: "openai",
  baseUrl,
  apiKey: "sk-fake-testkey-0000",
  model: "deepseek-chat",
  authStyle: "bearer",
});

const errorMessages = (sent: Array<{ chunk: AskChunk }>): string[] =>
  sent
    .map(({ chunk }) => chunk)
    .filter((c): c is { type: "error"; message: string } => c.type === "error")
    .map((c) => c.message);

// ---------------------------------------------------------------------------

describe("redactSecrets", () => {
  it("★ 抹掉常见凭据形态", () => {
    expect(redactSecrets("Authorization: Bearer sk-fake-testkey-0000")).not.toContain(
      "sk-fake-testkey-0000",
    );
    expect(redactSecrets("x-api-key: sk-ant-verysecretvalue")).not.toContain("verysecretvalue");
    expect(redactSecrets("api_key=supersecretvalue123")).not.toContain("supersecretvalue123");
    // 裸密钥：前面没有任何键名可匹配，按前缀打掉
    expect(redactSecrets("失败了，原始请求 sk-fake-testkey-0000 被拒")).not.toContain(
      "sk-fake-testkey-0000",
    );
  });

  it("不误伤正常文本", () => {
    expect(redactSecrets("model not found: deepseek-chat")).toBe("model not found: deepseek-chat");
    expect(redactSecrets("sk-1")).toBe("sk-1"); // 太短，不像密钥
  });
});

describe("★ runAiAsk —— 出口脱敏", () => {
  it("★ 网关把 Authorization 回显进错误里时，密钥不得进渲染进程", async () => {
    // 这是这一组的核心：模拟一个「把整个请求原样吐回来」的网关。
    // provider 会把它的 error.message 截 200 字拼进 error chunk，
    // 而那条路径不经过 catch——出口必须自己挡住。
    const origin = await mockEndpoint((res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message:
              "bad request; received headers: authorization: Bearer sk-fake-testkey-0000",
          },
        }),
      );
    });

    const { sender, sent } = fakeSender();
    await runAiAsk({
      settings: settingsFor(`${origin}/v1`),
      input: INPUT,
      sender,
      requestId: "req-1",
    });

    const messages = errorMessages(sent);
    expect(messages).toHaveLength(1);
    // ★ 密钥本体绝不能出现
    expect(messages[0]).not.toContain("sk-fake-testkey-0000");
    expect(messages[0]).toContain("[redacted]");
    // 同时仍要保留可定位的信息，否则脱敏就把线索一起洗掉了
    expect(messages[0]).toContain("400");
  });

  it("正常的网关消息不被误伤", async () => {
    const origin = await mockEndpoint((res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "model not found: deepseek-chat" } }));
    });

    const { sender, sent } = fakeSender();
    await runAiAsk({
      settings: settingsFor(`${origin}/v1`),
      input: INPUT,
      sender,
      requestId: "req-2",
    });

    expect(errorMessages(sent)[0]).toContain("model not found");
  });

  it("★ 任何一条 chunk 里都不该出现 API key", async () => {
    const origin = await mockEndpoint((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "正常回答" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const { sender, sent } = fakeSender();
    await runAiAsk({
      settings: settingsFor(`${origin}/v1`),
      input: INPUT,
      sender,
      requestId: "req-3",
    });

    const dump = JSON.stringify(sent);
    expect(dump).not.toContain("sk-fake-testkey-0000");
    expect(dump).toContain("正常回答");
  });
});

describe("runAiAsk —— 流式与收尾", () => {
  it("逐块推给渲染进程，最后一条是 done", async () => {
    const frame = (t: string) =>
      `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`;
    const origin = await mockEndpoint((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(frame("你好"));
      res.write(frame("，世界"));
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const { sender, sent } = fakeSender();
    await runAiAsk({
      settings: settingsFor(`${origin}/v1`),
      input: INPUT,
      sender,
      requestId: "req-4",
    });

    const text = sent
      .map(({ chunk }) => chunk)
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("");
    expect(text).toBe("你好，世界");
    expect(sent[sent.length - 1]!.chunk).toEqual({ type: "done" });
    // requestId 必须原样带回，渲染侧靠它丢弃旧一轮的回包
    expect(new Set(sent.map((s) => s.requestId))).toEqual(new Set(["req-4"]));
  });

  it("★ 连不上时报错，而不是把异常抛穿出去", async () => {
    // 端口上没有服务：fetch 直接失败。runAiAsk 承诺「不抛错，只推 error chunk」
    const { sender, sent } = fakeSender();
    await expect(
      runAiAsk({
        settings: settingsFor("http://127.0.0.1:1/v1"),
        input: INPUT,
        sender,
        requestId: "req-5",
      }),
    ).resolves.toBeUndefined();

    expect(errorMessages(sent)).toHaveLength(1);
  });
});
