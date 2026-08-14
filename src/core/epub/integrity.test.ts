/**
 * 尺子的自检。
 *
 * 光写一个 `assertBodyUnchanged` 是不够的——一个永远返回 ok 的校验器
 * 在所有正例上都会「通过」。所以这里的重点不是证明它对好数据说 OK，
 * 而是**人为挖洞，确认它真的抓得住**。
 */

import { describe, it, expect } from "vitest";
import { assertBodyUnchanged, extractText, MARK } from "./integrity.js";

const wrap = (body: string) => `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>t</title></head>
<body>${body}</body>
</html>`;

const ORIGINAL = wrap(
  `<p>栈帧的建立与销毁由调用者和被调用者共同完成，因此 leave 指令等价于两条指令。</p>` +
    `<p>下一段讲 <em>red zone</em> 的用法。</p>`,
);

describe("assertBodyUnchanged —— 正例：合法标记应判定为未改动", () => {
  it("单纯高亮（unwrap 后还原）", () => {
    const marked = wrap(
      `<p>栈帧的建立与销毁由<span class="${MARK.HL_CLASS}" id="hl-1">调用者和被调用者共同完成</span>，因此 leave 指令等价于两条指令。</p>` +
        `<p>下一段讲 <em>red zone</em> 的用法。</p>`,
    );
    expect(assertBodyUnchanged(ORIGINAL, marked).ok).toBe(true);
  });

  it("高亮 + 批注引用符 + 批注本体", () => {
    const marked = wrap(
      `<p>栈帧的建立与销毁由<span class="${MARK.HL_CLASS}" id="hl-1">调用者和被调用者共同完成</span>` +
        `<a epub:type="noteref" href="#note-1" class="${MARK.REF_CLASS}"><sup>✎</sup></a>` +
        `，因此 leave 指令等价于两条指令。</p>` +
        `<p>下一段讲 <em>red zone</em> 的用法。</p>` +
        `<aside epub:type="footnote" id="note-1" class="${MARK.NOTE_CLASS}"><p>回头查 §3.7.4</p></aside>`,
    );
    expect(assertBodyUnchanged(ORIGINAL, marked).ok).toBe(true);
  });

  it("跨元素高亮：选区穿过 <em> 边界，切成多个 span", () => {
    // 「下一段讲 red zone 的」跨了 <em>，必须切成 3 段各自包裹
    const marked = wrap(
      `<p>栈帧的建立与销毁由调用者和被调用者共同完成，因此 leave 指令等价于两条指令。</p>` +
        `<p><span class="${MARK.HL_CLASS}" data-hl="2" id="hl-2">下一段讲 </span>` +
        `<em><span class="${MARK.HL_CLASS}" data-hl="2">red zone</span></em>` +
        `<span class="${MARK.HL_CLASS}" data-hl="2"> 的</span>用法。</p>`,
    );
    expect(assertBodyUnchanged(ORIGINAL, marked).ok).toBe(true);
  });

  it("嵌套高亮：unwrap 应递归处理", () => {
    const marked = wrap(
      `<p>栈帧的建立与销毁由<span class="${MARK.HL_CLASS}">调用者<span class="${MARK.HL_CLASS}">和被调用者</span>共同完成</span>，因此 leave 指令等价于两条指令。</p>` +
        `<p>下一段讲 <em>red zone</em> 的用法。</p>`,
    );
    expect(assertBodyUnchanged(ORIGINAL, marked).ok).toBe(true);
  });
});

describe("assertBodyUnchanged —— 灵敏度：人为挖洞必须被抓住", () => {
  it("吃掉一个空格（DOM 切分最典型的静默 bug）", () => {
    const marked = wrap(
      `<p>栈帧的建立与销毁由调用者和被调用者共同完成，因此 leave 指令等价于两条指令。</p>` +
        `<p>下一段讲 <em>red zone</em>的用法。</p>`, // </em> 后少了一个空格
    );
    const r = assertBodyUnchanged(ORIGINAL, marked);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("发生变化");
  });

  it("丢掉一个汉字", () => {
    const marked = wrap(
      `<p>栈帧的建立与销毁由调用者和被调用共同完成，因此 leave 指令等价于两条指令。</p>` +
        `<p>下一段讲 <em>red zone</em> 的用法。</p>`,
    );
    expect(assertBodyUnchanged(ORIGINAL, marked).ok).toBe(false);
  });

  it("整段消失", () => {
    const marked = wrap(
      `<p>栈帧的建立与销毁由调用者和被调用者共同完成，因此 leave 指令等价于两条指令。</p>`,
    );
    expect(assertBodyUnchanged(ORIGINAL, marked).ok).toBe(false);
  });

  it("批注引用符没打 class，剥不掉 → 正文被污染，必须报错", () => {
    const marked = wrap(
      `<p>栈帧的建立与销毁由调用者和被调用者共同完成<a href="#note-1"><sup>✎</sup></a>，因此 leave 指令等价于两条指令。</p>` +
        `<p>下一段讲 <em>red zone</em> 的用法。</p>`,
    );
    const r = assertBodyUnchanged(ORIGINAL, marked);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("✎");
  });

  it("文字顺序被调换（长度相同，最阴的一种）", () => {
    const marked = wrap(
      `<p>栈帧的销毁与建立由调用者和被调用者共同完成，因此 leave 指令等价于两条指令。</p>` +
        `<p>下一段讲 <em>red zone</em> 的用法。</p>`,
    );
    expect(assertBodyUnchanged(ORIGINAL, marked).ok).toBe(false);
  });

  it("差异位置要能精确定位，便于排查", () => {
    const marked = wrap(
      `<p>栈帧的建立与销毁由调用者和被调用者共同完XX，因此 leave 指令等价于两条指令。</p>` +
        `<p>下一段讲 <em>red zone</em> 的用法。</p>`,
    );
    const r = assertBodyUnchanged(ORIGINAL, marked);
    expect(r.ok).toBe(false);
    expect(r.diffAt).toBe("栈帧的建立与销毁由调用者和被调用者共同完".length);
  });
});

describe("extractText", () => {
  it("strip=false 时保留全部文本", () => {
    expect(extractText(ORIGINAL, { strip: false })).toContain("red zone");
  });

  it("XHTML 不合法时应抛错，而不是静默返回空串", () => {
    expect(() => extractText("<p>没闭合", { strip: false })).toThrow();
  });
});
