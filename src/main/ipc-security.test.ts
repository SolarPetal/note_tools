import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BOOK_DOCUMENT_CSP,
  expectNoArguments,
  expectOneArgument,
  isAllowedAiBaseUrl,
  isAllowedExternalUrl,
  isBookId,
  isTrustedAppUrl,
  isTrustedIpcContext,
  normalizePackagePath,
  parseBookResourceUrl,
  readAiAskArgs,
  readAiSettingsSaveArgs,
  readAllowedExternalUrl,
  readBookId,
  readChapterSaveArgs,
  readSearchAnnotationsArgs,
  readReadingState,
  readStateSaveArgs,
} from "../shared/ipc.js";

const BOOK_ID = "0123456789abcdef";

describe("Electron 信任边界纯函数", () => {
  it("只把固定 app document 视为可信 IPC 来源", () => {
    expect(isTrustedAppUrl("nt://local/app/index.html")).toBe(true);
    expect(isTrustedAppUrl("nt://local/app/index.html#notes")).toBe(true);

    expect(isTrustedAppUrl(`nt://local/book/${BOOK_ID}/chapter.xhtml`)).toBe(false);
    expect(isTrustedAppUrl("nt://local/app/index.html?debug=1")).toBe(false);
    expect(isTrustedAppUrl("nt://local.evil/app/index.html")).toBe(false);
    expect(isTrustedAppUrl("https://local/app/index.html")).toBe(false);
  });

  it("IPC 必须同时来自可信 sender、可信 frame，且 frame 是 main frame", () => {
    const trusted = "nt://local/app/index.html";
    expect(isTrustedIpcContext({ senderUrl: trusted, frameUrl: trusted, isMainFrame: true })).toBe(true);
    expect(isTrustedIpcContext({ senderUrl: trusted, frameUrl: trusted, isMainFrame: false })).toBe(false);
    expect(
      isTrustedIpcContext({
        senderUrl: trusted,
        frameUrl: `nt://local/book/${BOOK_ID}/chapter.xhtml`,
        isMainFrame: false,
      }),
    ).toBe(false);
  });

  it("系统浏览器只允许无凭据的 https URL", () => {
    expect(isAllowedExternalUrl("https://example.com/read?q=1")).toBe(true);
    expect(isAllowedExternalUrl("http://example.com")).toBe(false);
    expect(isAllowedExternalUrl("file:///C:/Windows/System32/calc.exe")).toBe(false);
    expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedExternalUrl("https://user:secret@example.com/")).toBe(false);

    expect(readAllowedExternalUrl("https://example.com/read?q=1")).toBe(
      "https://example.com/read?q=1",
    );
    expect(() => readAllowedExternalUrl("http://example.com")).toThrow(TypeError);
    expect(() => readAllowedExternalUrl("https://user:secret@example.com/")).toThrow(TypeError);
  });

  it("书页 URL 必须带合法 bookId，并规范化包内路径", () => {
    expect(parseBookResourceUrl(`nt://local/book/${BOOK_ID}/Text/chapter%201.xhtml#p1`)).toEqual({
      bookId: BOOK_ID,
      resourcePath: "Text/chapter 1.xhtml",
    });
    expect(parseBookResourceUrl(`nt://local/book/${BOOK_ID}/Text/chapter.xhtml?raw=1`)).toBeNull();
    expect(parseBookResourceUrl("nt://local/book/not-an-id/Text/chapter.xhtml")).toBeNull();
    expect(parseBookResourceUrl(`https://local/book/${BOOK_ID}/Text/chapter.xhtml`)).toBeNull();

    expect(normalizePackagePath("OPS/../Text/chapter.xhtml")).toBe("Text/chapter.xhtml");
    expect(normalizePackagePath("../outside.xhtml")).toBeNull();
    expect(normalizePackagePath("Text\\chapter.xhtml")).toBeNull();
  });
});

describe("IPC runtime validation", () => {
  it("bookId 固定为 fingerprint 的 16 位小写十六进制", () => {
    expect(isBookId(BOOK_ID)).toBe(true);
    expect(isBookId("0123456789ABCDEF")).toBe(false);
    expect(isBookId("../original.epub")).toBe(false);
    expect(isBookId(12)).toBe(false);
  });

  it("严格校验参数数量和 chapter:save 结构", () => {
    expect(() => expectNoArguments([])).not.toThrow();
    expect(() => expectNoArguments([1])).toThrow(TypeError);
    expect(expectOneArgument([BOOK_ID])).toBe(BOOK_ID);
    expect(() => expectOneArgument([])).toThrow(TypeError);

    expect(
      readChapterSaveArgs({
        bookId: BOOK_ID,
        chapterPath: "Text/chapter.xhtml",
        xhtml: "<html/>",
      }),
    ).toEqual({ bookId: BOOK_ID, chapterPath: "Text/chapter.xhtml", xhtml: "<html/>" });
    expect(() => readChapterSaveArgs({ bookId: BOOK_ID, chapterPath: 1, xhtml: "<html/>" })).toThrow(
      TypeError,
    );
    expect(() => readChapterSaveArgs({ bookId: BOOK_ID, chapterPath: "x", xhtml: null })).toThrow(
      TypeError,
    );
  });

  it("★ book:delete 走的是 readBookId —— 它的后果是递归删目录", () => {
    // 通道本身在 main/index.ts 里注册，这里锁住它依赖的那个 validator 的口径：
    // 只放行 16 位小写十六进制，任何能构成路径穿越的形态都进不来。
    expect(readBookId(BOOK_ID)).toBe(BOOK_ID);

    for (const evil of [
      "..",
      "../other",
      "a/b",
      "a\\b",
      "C:/Windows",
      "0123456789ABCDEF", // 大写
      "0123456789abcde", // 15 位
      "0123456789abcdef0", // 17 位
      "",
    ]) {
      expect(() => readBookId(evil)).toThrow(TypeError);
    }
  });

  it("reading state 只接受有限范围内的整数和比例", () => {
    expect(readStateSaveArgs({ bookId: BOOK_ID, chapterIndex: 2, scrollRatio: 0.25 })).toEqual({
      bookId: BOOK_ID,
      chapterIndex: 2,
      scrollRatio: 0.25,
    });
    expect(() =>
      readStateSaveArgs({ bookId: BOOK_ID, chapterIndex: 1.5, scrollRatio: 0.25 }),
    ).toThrow(TypeError);
    expect(() =>
      readStateSaveArgs({ bookId: BOOK_ID, chapterIndex: 1, scrollRatio: Number.NaN }),
    ).toThrow(TypeError);
    expect(() =>
      readStateSaveArgs({ bookId: BOOK_ID, chapterIndex: 1, scrollRatio: 1.01 }),
    ).toThrow(TypeError);

    const stored = { chapterIndex: 1, scrollRatio: 0.5, updatedAt: "2026-07-28T00:00:00.000Z" };
    expect(readReadingState(stored, 3)).toEqual({ chapterIndex: 1, scrollRatio: 0.5 });
    expect(readReadingState({ ...stored, chapterIndex: 3 }, 3)).toBeNull();
    expect(readReadingState({ ...stored, updatedAt: "not-a-date" }, 3)).toBeNull();
  });
});

describe("AI 信任边界", () => {
  const SETTINGS = {
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
    apiKey: "sk-test-key",
    model: "claude-sonnet-5",
    authStyle: "x-api-key",
  };
  const ASK = {
    requestId: "0123456789abcdef",
    bookId: BOOK_ID,
    chapterPath: "Text/chapter.xhtml",
    quote: "栈帧的建立与销毁由调用者和被调用者共同完成",
    question: "这段在讲什么",
  };

  it("★ Base URL 只放行 https；明文 http 等于把 API key 广播出去", () => {
    expect(isAllowedAiBaseUrl("https://api.anthropic.com")).toBe(true);
    expect(isAllowedAiBaseUrl("https://gateway.internal/v1/messages")).toBe(true);

    expect(isAllowedAiBaseUrl("http://api.anthropic.com")).toBe(false);
    expect(isAllowedAiBaseUrl("ftp://api.anthropic.com")).toBe(false);
    expect(isAllowedAiBaseUrl("file:///C:/keys.txt")).toBe(false);
    expect(isAllowedAiBaseUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedAiBaseUrl("api.anthropic.com")).toBe(false);
    expect(isAllowedAiBaseUrl("")).toBe(false);
    expect(isAllowedAiBaseUrl(`https://host/${"x".repeat(2048)}`)).toBe(false);
  });

  it("★ Base URL 拒绝任何 userinfo——凭据会漏进日志、报错与 Referer", () => {
    expect(isAllowedAiBaseUrl("https://user:secret@api.anthropic.com/")).toBe(false);
    expect(isAllowedAiBaseUrl("https://user@api.anthropic.com/")).toBe(false);
    // 只带 password 的形式同样要拦
    expect(isAllowedAiBaseUrl("https://:secret@api.anthropic.com/")).toBe(false);
  });

  it("http 的唯一例外是回环——本地 Ollama / vLLM 的流量不出网卡", () => {
    expect(isAllowedAiBaseUrl("http://localhost:11434/v1")).toBe(true);
    expect(isAllowedAiBaseUrl("http://127.0.0.1:8000/v1")).toBe(true);
    expect(isAllowedAiBaseUrl("http://127.9.9.9:8000")).toBe(true); // 整个 127.0.0.0/8
    expect(isAllowedAiBaseUrl("http://[::1]:11434")).toBe(true);

    // 看着像回环但不是——这类名字最容易被拿来钓明文 key
    expect(isAllowedAiBaseUrl("http://localhost.evil.com")).toBe(false);
    expect(isAllowedAiBaseUrl("http://0.0.0.0:11434")).toBe(false);
    expect(isAllowedAiBaseUrl("http://192.168.1.10:11434")).toBe(false);
  });

  it("★ 存过盘的 baseUrl 也必须过同一道闸——写入拦得住的，读取不能放行", () => {
    // 回归锁：loadAiSettings 从前只检查 `typeof === "string"`，于是
    // isAllowedAiBaseUrl 只守住了保存那一侧。而 ai-settings.json 是用户目录下
    // 一个普通 JSON 文件，手工改成 http://evil.com 就能让 API key 明文外发。
    //
    // 下面这些形态在**写入**时会被拒，因此在**读取**时也必须被拒。
    for (const tampered of [
      "http://evil.com",                       // 明文 http，非回环
      "https://user:secret@api.example.com/v1", // 夹凭据
      "http://localhost.evil.com/v1",           // 伪装成回环
      "file:///C:/keys.txt",
      "",
    ]) {
      expect(isAllowedAiBaseUrl(tampered)).toBe(false);
    }
    // 反证：正常配置照常放行，修复不能误伤第三方端点
    for (const good of [
      "https://api.deepseek.com/v1",
      "https://openrouter.ai/api/v1",
      "http://localhost:11434/v1",
      "https://gw.company.com:8443/proxy/anthropic",
    ]) {
      expect(isAllowedAiBaseUrl(good)).toBe(true);
    }
  });

  it("AI 设置逐字段校验，并给凭据与模型名封顶", () => {
    expect(readAiSettingsSaveArgs(SETTINGS)).toEqual(SETTINGS);
    expect(readAiSettingsSaveArgs({ ...SETTINGS, protocol: "openai" }).protocol).toBe("openai");

    expect(() => readAiSettingsSaveArgs(null)).toThrow(TypeError);
    expect(() => readAiSettingsSaveArgs([SETTINGS])).toThrow(TypeError);
    expect(() => readAiSettingsSaveArgs({ ...SETTINGS, protocol: "gemini" })).toThrow(TypeError);
    expect(() => readAiSettingsSaveArgs({ ...SETTINGS, baseUrl: "http://evil.com" })).toThrow(
      TypeError,
    );
    // 全空白的 key 不算配置好，否则会带着空 Authorization 发一次无谓请求
    expect(() => readAiSettingsSaveArgs({ ...SETTINGS, apiKey: "   " })).toThrow(TypeError);
    expect(() => readAiSettingsSaveArgs({ ...SETTINGS, apiKey: "x".repeat(513) })).toThrow(
      TypeError,
    );
    expect(() => readAiSettingsSaveArgs({ ...SETTINGS, model: "" })).toThrow(TypeError);
    expect(() => readAiSettingsSaveArgs({ ...SETTINGS, model: "m".repeat(129) })).toThrow(TypeError);
  });

  it("★ 认证方式是闭集，且缺省回落到官方方式", () => {
    // 这个字段决定 key 放进 X-Api-Key 还是 Authorization: Bearer。
    // 猜错的症状是 401，而那个 key 在用户的 CLI 里明明能用——所以必须显式、必须校验。
    expect(readAiSettingsSaveArgs({ ...SETTINGS, authStyle: "bearer" }).authStyle).toBe("bearer");
    expect(readAiSettingsSaveArgs({ ...SETTINGS, authStyle: "x-api-key" }).authStyle).toBe(
      "x-api-key",
    );

    // ★ 缺省 = 加这个字段之前的行为（只发 X-Api-Key）。老配置升级后不能变。
    // `null` 与 `undefined` 同等对待——两者都表示「没给值」，回落到安全默认，
    // 而不是让整次保存失败。
    const { authStyle, ...withoutAuthStyle } = SETTINGS;
    expect(authStyle).toBe("x-api-key"); // 前提：夹具里确实有这个字段
    expect(readAiSettingsSaveArgs(withoutAuthStyle).authStyle).toBe("x-api-key");
    expect(readAiSettingsSaveArgs({ ...SETTINGS, authStyle: undefined }).authStyle).toBe(
      "x-api-key",
    );
    expect(readAiSettingsSaveArgs({ ...SETTINGS, authStyle: null }).authStyle).toBe("x-api-key");

    // 但**给了值就必须是闭集里的**。大小写敏感，不做模糊匹配
    for (const bad of ["Bearer", "BEARER", "x_api_key", "basic", "", 7, {}]) {
      expect(() => readAiSettingsSaveArgs({ ...SETTINGS, authStyle: bad })).toThrow(TypeError);
    }
  });

  it("★ 提问参数沿用 bookId / 章节路径的既有规则，不给 AI 开后门", () => {
    expect(readAiAskArgs(ASK)).toEqual(ASK);

    expect(() => readAiAskArgs(null)).toThrow(TypeError);
    expect(() => readAiAskArgs({ ...ASK, bookId: "../original.epub" })).toThrow(TypeError);
    expect(() => readAiAskArgs({ ...ASK, chapterPath: "" })).toThrow(TypeError);
    expect(() => readAiAskArgs({ ...ASK, chapterPath: "Text/ch\0.xhtml" })).toThrow(TypeError);
    expect(() => readAiAskArgs({ ...ASK, chapterPath: 1 })).toThrow(TypeError);
  });

  it("requestId 必须是小写十六进制——渲染进程靠它丢弃旧一轮的回包", () => {
    expect(readAiAskArgs({ ...ASK, requestId: "abcdef12" }).requestId).toBe("abcdef12");

    expect(() => readAiAskArgs({ ...ASK, requestId: "ABCDEF12" })).toThrow(TypeError);
    expect(() => readAiAskArgs({ ...ASK, requestId: "abcdef1" })).toThrow(TypeError); // 太短
    expect(() => readAiAskArgs({ ...ASK, requestId: "a".repeat(33) })).toThrow(TypeError);
    expect(() => readAiAskArgs({ ...ASK, requestId: "not-hex-id-here!" })).toThrow(TypeError);
  });

  it("★ 空问题要放行（首次提问就是「解释这段」），但引文不能空、也不能无上限", () => {
    expect(readAiAskArgs({ ...ASK, question: "" }).question).toBe("");

    expect(() => readAiAskArgs({ ...ASK, quote: "   " })).toThrow(TypeError);
    expect(() => readAiAskArgs({ ...ASK, quote: "q".repeat(20_001) })).toThrow(TypeError);
    expect(() => readAiAskArgs({ ...ASK, question: "q".repeat(4_001) })).toThrow(TypeError);
    expect(() => readAiAskArgs({ ...ASK, question: null })).toThrow(TypeError);
  });
});

describe("检索参数校验", () => {
  it("正常参数放行；colors 省略时按空数组处理", () => {
    expect(readSearchAnnotationsArgs({ query: "volatile", colors: ["sky"] })).toEqual({
      query: "volatile",
      colors: ["sky"],
    });
    expect(readSearchAnnotationsArgs({ query: "volatile" })).toEqual({
      query: "volatile",
      colors: [],
    });
  });

  it("★ 正则元字符原样放行——检索走 includes，不编译正则", () => {
    // 这里刻意**不**拒绝它们：`.* ` 就是两个普通字符，用户完全可能想搜它。
    // 真正的保证在 core 那侧（String.includes），这条只是确认校验层没有多事。
    for (const query of [".*", "[a-z]", "(", "\\", "^$", "a|b"]) {
      expect(readSearchAnnotationsArgs({ query }).query).toBe(query);
    }
  });

  it("拒绝超长检索词与非字符串", () => {
    expect(() => readSearchAnnotationsArgs({ query: "x".repeat(201) })).toThrow(TypeError);
    expect(() => readSearchAnnotationsArgs({ query: 7 })).toThrow(TypeError);
    expect(() => readSearchAnnotationsArgs({ query: null })).toThrow(TypeError);
    expect(() => readSearchAnnotationsArgs(null)).toThrow(TypeError);
    expect(() => readSearchAnnotationsArgs([{ query: "x" }])).toThrow(TypeError);
  });

  it("★ 颜色必须是已知色名——它会被拿去比对，也可能进 class", () => {
    expect(() => readSearchAnnotationsArgs({ query: "x", colors: ["purple"] })).toThrow(TypeError);
    expect(() => readSearchAnnotationsArgs({ query: "x", colors: ["amber nt-evil"] })).toThrow(
      TypeError,
    );
    expect(() => readSearchAnnotationsArgs({ query: "x", colors: [7] })).toThrow(TypeError);
    expect(() => readSearchAnnotationsArgs({ query: "x", colors: "sky" })).toThrow(TypeError);
    expect(() =>
      readSearchAnnotationsArgs({ query: "x", colors: new Array(17).fill("sky") }),
    ).toThrow(TypeError);
  });

  it("★ limit 不在 wire 上——返回条数只能由主进程决定", () => {
    // 让渲染进程指定返回条数，等于允许它要求「返回十万条」。
    // 校验结果里根本不该出现这个字段。
    const parsed = readSearchAnnotationsArgs({ query: "x", limit: 100_000 });
    expect(parsed).not.toHaveProperty("limit");
    expect(Object.keys(parsed).sort()).toEqual(["colors", "query"]);
  });
});

describe("静态文档防线", () => {
  it("书页 CSP 双重禁用脚本，并保留父页同源 DOM 访问", () => {
    expect(BOOK_DOCUMENT_CSP).toContain("script-src 'none'");
    expect(BOOK_DOCUMENT_CSP).toContain("object-src 'none'");
    expect(BOOK_DOCUMENT_CSP).toContain("sandbox allow-same-origin allow-popups");
    expect(BOOK_DOCUMENT_CSP).not.toContain("allow-scripts");
  });

  it("★ app 页 CSP 禁止一切网络出口——API key 能只留在 Main 全靠这一条", () => {
    const html = readFileSync(path.resolve("src/renderer/index.html"), "utf8");
    const csp = /<meta\s+http-equiv="Content-Security-Policy"[^>]*content="([^"]*)"/i.exec(html)?.[1] ?? "";

    expect(csp).not.toBe("");
    expect(csp).toContain("default-src 'none'");
    // 放宽这一条就等于给渲染进程开了外发通道，密钥不过桥的论证会随之失效
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    // 脚本与样式只能来自 app 自己，不允许 inline 或任意远端
    expect(csp).toContain("script-src nt://local/app/");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
  });

  it("reader iframe 保留同源 DOM 与外链入口，但没有 allow-scripts", () => {
    const html = readFileSync(path.resolve("src/renderer/index.html"), "utf8");
    const iframe = /<iframe\b[^>]*\bid=["']viewer["'][^>]*>/i.exec(html)?.[0] ?? "";
    expect(iframe).toContain('sandbox="allow-same-origin allow-popups"');
    expect(iframe).not.toContain("allow-scripts");
  });
});
