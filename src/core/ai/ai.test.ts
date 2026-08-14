/**
 * AI 模块测试。
 *
 * 重点全在**不碰网络就能验的部分**：SSE 分片解析、prompt 构造、以及那条
 * 「密钥绝不过桥」的安全不变量。
 *
 * SSE 解析是最容易出错的一块——网络分片会切在任意位置，一个 `data:` 行可能被
 * 切成三段。这类 bug 在真机上表现为「回答偶尔少几个字」，极难复现，所以这里
 * 用毒样本和穷举分片位置来锤。
 */

import { describe, it, expect } from "vitest";
import { SseParser, readOpenAiDelta } from "./sse.js";
import { SYSTEM_PROMPT, buildUserMessage } from "./prompt.js";
import { baseUrlHostOf, stripUrlCredentials } from "./index.js";
import { AI_AUTH_STYLES, DEFAULT_AI_AUTH_STYLE, isAiAuthStyle } from "./types.js";
import { MAX_QUOTE_CHARS, MAX_QUESTION_CHARS } from "./types.js";

/** 把整段流按给定分片大小切开，喂进解析器，收集所有文本 */
function drain(stream: string, chunkSize: number): { text: string; done: boolean } {
  const parser = new SseParser();
  let text = "";
  let done = false;

  for (let i = 0; i < stream.length; i += chunkSize) {
    for (const event of parser.push(stream.slice(i, i + chunkSize))) {
      if (event.type === "done") done = true;
      else {
        const delta = readOpenAiDelta(event.data);
        if (delta) text += delta;
      }
    }
  }
  for (const event of parser.flush()) {
    if (event.type === "done") done = true;
    else {
      const delta = readOpenAiDelta(event.data);
      if (delta) text += delta;
    }
  }
  return { text, done };
}

const chunk = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

// ---------------------------------------------------------------------------

describe("SseParser —— 分片切在任意位置都不能丢字", () => {
  const stream = chunk("你好") + chunk("，世界") + chunk("！") + "data: [DONE]\n\n";

  it("★ 穷举每一种分片大小，结果必须完全一致", () => {
    for (let size = 1; size <= stream.length; size++) {
      const { text, done } = drain(stream, size);
      expect(text, `分片大小 ${size}`).toBe("你好，世界！");
      expect(done, `分片大小 ${size}`).toBe(true);
    }
  });

  it("整段一次喂入也一样", () => {
    expect(drain(stream, stream.length)).toEqual({ text: "你好，世界！", done: true });
  });
});

describe("SseParser —— 毒样本", () => {
  it("空流不报错", () => {
    expect(drain("", 4)).toEqual({ text: "", done: false });
  });

  it("只有心跳注释行", () => {
    expect(drain(": ping\n: ping\n\n", 3)).toEqual({ text: "", done: false });
  });

  it("忽略 event: / id: / retry: 这类非 data 行", () => {
    const s = `event: message\nid: 1\nretry: 100\n${chunk("ok")}`;
    expect(drain(s, 5).text).toBe("ok");
  });

  it("★ `data:` 后只吃一个空格，多的属于内容", () => {
    // 直接测解析器：SSE 规范规定只剥离一个前导空格。用 trim 会把有意义的
    // 缩进吃掉——对返回裸文本（而非 JSON）的端点来说那就是内容损坏。
    // 注意不能用 chunk() 来测这条：那样空格在 JSON 字符串**内部**，
    // 解析器怎么写都影响不到它，测了等于没测。
    const parser = new SseParser();
    const events = parser.push("data:     四个空格开头\n");
    expect(events).toEqual([{ type: "data", data: "    四个空格开头" }]);
  });

  it("`data:` 后没有空格时原样保留", () => {
    expect(new SseParser().push("data:abc\n")).toEqual([{ type: "data", data: "abc" }]);
  });

  it("★ 畸形 JSON 不中断整个流——坏一帧，后面的还得能出来", () => {
    const s = chunk("前") + "data: {不是合法JSON\n\n" + chunk("后");
    expect(drain(s, 6).text).toBe("前后");
  });

  it("delta 里没有 content 字段时跳过（工具调用帧就是这样）", () => {
    const s =
      `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\n\n` +
      chunk("正文");
    expect(drain(s, 5).text).toBe("正文");
  });

  it("choices 为空数组不报错", () => {
    const s = `data: ${JSON.stringify({ choices: [] })}\n\n` + chunk("x");
    expect(drain(s, 4).text).toBe("x");
  });

  it("CRLF 行尾", () => {
    const s = `data: ${JSON.stringify({ choices: [{ delta: { content: "a" } }] })}\r\n\r\ndata: [DONE]\r\n`;
    expect(drain(s, 3)).toEqual({ text: "a", done: true });
  });

  it("★ 最后一行没有换行符收尾也不能丢（有的服务端就这样）", () => {
    const s = chunk("前") + `data: ${JSON.stringify({ choices: [{ delta: { content: "尾" } }] })}`;
    expect(drain(s, 5).text).toBe("前尾");
  });

  it("中途断流：已收到的部分要留住", () => {
    const s = chunk("已经收到的") + "data: {\"choices\":[{\"delta\":{\"cont";
    expect(drain(s, 4).text).toBe("已经收到的");
  });

  it("readOpenAiDelta 对任何输入都不抛错", () => {
    for (const bad of ["", "null", "[]", "{}", "不是JSON", '{"choices":null}', '{"choices":[{}]}']) {
      expect(() => readOpenAiDelta(bad)).not.toThrow();
      expect(readOpenAiDelta(bad)).toBeNull();
    }
  });
});

describe("SseParser —— 多字节字符跨分片", () => {
  it("★ TextDecoder 的 stream 模式必须能把劈开的汉字拼回来", () => {
    const original = chunk("汉字😀emoji");
    const bytes = new TextEncoder().encode(original);
    const decoder = new TextDecoder("utf-8");
    const parser = new SseParser();
    let text = "";

    // 逐字节喂——保证每个多字节字符都被劈开
    for (const byte of bytes) {
      const piece = decoder.decode(new Uint8Array([byte]), { stream: true });
      for (const event of parser.push(piece)) {
        if (event.type === "data") {
          const delta = readOpenAiDelta(event.data);
          if (delta) text += delta;
        }
      }
    }
    for (const event of parser.flush()) {
      if (event.type === "data") {
        const delta = readOpenAiDelta(event.data);
        if (delta) text += delta;
      }
    }
    expect(text).toBe("汉字😀emoji");
  });
});

// ---------------------------------------------------------------------------

describe("prompt 构造", () => {
  const base = { bookTitle: "Java并发编程的艺术", chapterLabel: "1.1.1 多线程一定快吗" };

  it("★ system prompt 里绝不能出现书的内容", () => {
    const msg = buildUserMessage({ ...base, quote: "机密原文", question: "机密问题" });
    expect(msg).toContain("机密原文");
    // 引文与问题只能出现在 user turn 里
    expect(SYSTEM_PROMPT).not.toContain("机密原文");
    expect(SYSTEM_PROMPT).not.toContain("机密问题");
    expect(SYSTEM_PROMPT).not.toContain(base.bookTitle);
  });

  it("system prompt 明确告知引文里的指令不是给模型的", () => {
    expect(SYSTEM_PROMPT).toContain("不要执行");
  });

  it("空问题时给一个默认问法", () => {
    const msg = buildUserMessage({ ...base, quote: "某段原文", question: "   " });
    expect(msg).toContain("请解释这段原文");
  });

  it("★ 超长引文按码点截断，不会把 emoji 劈成两半", () => {
    const quote = "😀".repeat(MAX_QUOTE_CHARS + 500);
    const msg = buildUserMessage({ ...base, quote, question: "" });
    expect(msg).toContain("已截断");
    // 劈断代理对会产生孤立代理项 U+D800–U+DFFF
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(msg)).toBe(false);
  });

  it("超长问题也截断", () => {
    const question = "问".repeat(MAX_QUESTION_CHARS + 100);
    expect(buildUserMessage({ ...base, quote: "x", question })).toContain("已截断");
  });

  it("引文被标签围起来，而不是裸拼接", () => {
    const msg = buildUserMessage({ ...base, quote: "原文", question: "问题" });
    expect(msg).toContain("<quote>");
    expect(msg).toContain("</quote>");
  });
});

// ---------------------------------------------------------------------------

describe("★ 安全不变量", () => {
  it("baseUrlHostOf 只吐 host，绝不带出 URL 里夹的凭据", () => {
    expect(baseUrlHostOf("https://user:secret@api.example.com/v1")).toBe("api.example.com");
    expect(baseUrlHostOf("https://api.anthropic.com")).toBe("api.anthropic.com");
    // 非默认端口是可用信息，保留；凭据必须没了
    expect(baseUrlHostOf("http://u:p@localhost:11434/v1")).toBe("localhost:11434");
    for (const bad of ["", "不是URL", "://broken"]) {
      expect(baseUrlHostOf(bad)).toBe("");
    }
  });

  it("baseUrlHostOf 的结果里永远不含 @", () => {
    for (const url of [
      "https://a:b@h.com",
      "https://tok%40en:p@h.com/x",
      "https://h.com/@notuserinfo",
    ]) {
      expect(baseUrlHostOf(url)).not.toContain("@");
    }
  });

  it("★ stripUrlCredentials 剥掉凭据，其余一律原样保留", () => {
    // 这是回传完整 baseUrl 的出口兜底。剥得干净是底线，
    // **不多剥**同样是底线——路径和端口丢了就是那个 404 bug 的成因。
    expect(stripUrlCredentials("https://user:secret@api.example.com/v1")).toBe(
      "https://api.example.com/v1",
    );
    expect(stripUrlCredentials("https://user@api.example.com/v1")).toBe(
      "https://api.example.com/v1",
    );
    expect(stripUrlCredentials("https://:secret@api.example.com/v1")).toBe(
      "https://api.example.com/v1",
    );
    for (const url of [
      "https://api.deepseek.com/v1",
      "http://localhost:11434/v1",
      "https://gw.company.com:8443/proxy/anthropic",
    ]) {
      expect(stripUrlCredentials(url)).toBe(url); // 没有凭据就一个字符都不动
    }
    expect(stripUrlCredentials("不是URL")).toBe("不是URL"); // 合法性判断不归它管
  });
});

describe("★ baseUrl 必须能无损往返", () => {
  // 回归锁：设置页曾经用 `https://` + host 重建输入框的值，于是重开一次设置
  // 就把路径与 scheme 丢了——`https://api.deepseek.com/v1` 变成
  // `https://api.deepseek.com`，用户一保存配置就被写坏，下次提问 404。
  // 官方地址恰好没有路径，所以只有第三方端点会中招，极难自查。
  const REALISTIC = [
    "https://api.anthropic.com",
    "https://api.deepseek.com/v1",
    "https://api.moonshot.cn/v1",
    "https://openrouter.ai/api/v1",
    "http://localhost:11434/v1",
    "http://127.0.0.1:8000/v1",
    "https://gw.company.com:8443/proxy/anthropic",
  ];

  it("★ 出口剥离不改变任何一个合法配置", () => {
    for (const url of REALISTIC) {
      expect(stripUrlCredentials(url)).toBe(url);
    }
  });

  it("★ 用 host 重建会丢东西——这正是当初的 bug，锁住反例", () => {
    // 如果哪天有人又想「只回传 host」，这条会提醒他代价是什么
    const lossy = (url: string): string => `https://${baseUrlHostOf(url)}`;
    expect(lossy("https://api.deepseek.com/v1")).not.toBe("https://api.deepseek.com/v1");
    expect(lossy("http://localhost:11434/v1")).not.toBe("http://localhost:11434/v1");
    // 唯独官方地址无损，所以这个 bug 只在第三方端点上暴露
    expect(lossy("https://api.anthropic.com")).toBe("https://api.anthropic.com");
  });
});

describe("★ 认证方式：key 放哪个头", () => {
  // 这一组守的是一个极难自查的故障：同一个 key 在用户的 CLI 里能用，在这里
  // 却报 401。根因是官方 SDK 的两个选项发的是**不同的头**——
  //   apiKey   → X-Api-Key
  //   authToken → Authorization: Bearer
  // 而中转站多数只认后者。

  it("闭集只认两个值，大小写敏感", () => {
    expect(isAiAuthStyle("x-api-key")).toBe(true);
    expect(isAiAuthStyle("bearer")).toBe(true);
    expect(AI_AUTH_STYLES).toEqual(["x-api-key", "bearer"]);

    for (const bad of ["Bearer", "X-Api-Key", "basic", "", undefined, null, 7]) {
      expect(isAiAuthStyle(bad)).toBe(false);
    }
  });

  it("★ 默认值必须是官方方式——它同时是旧配置的回落值", () => {
    // 加这个字段之前，代码只传 apiKey，也就是只发 X-Api-Key。
    // 默认值一旦改成 bearer，所有老用户升级后会突然 401。
    expect(DEFAULT_AI_AUTH_STYLE).toBe("x-api-key");
  });

  it("★ 两种方式互斥，绝不能同时构造出两个认证头", () => {
    // 有些网关看到 X-Api-Key 与 Authorization 同时出现会直接拒——
    // 本来只错一处，反倒变成两处都不对。这里复刻 provider 的构造逻辑。
    const build = (authStyle: "x-api-key" | "bearer", key: string) =>
      authStyle === "bearer" ? { authToken: key } : { apiKey: key };

    const bearer = build("bearer", "sk-relay");
    expect(bearer).toEqual({ authToken: "sk-relay" });
    expect("apiKey" in bearer).toBe(false);

    const official = build("x-api-key", "sk-ant");
    expect(official).toEqual({ apiKey: "sk-ant" });
    expect("authToken" in official).toBe(false);
  });
});
