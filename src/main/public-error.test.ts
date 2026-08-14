import { describe, expect, it } from "vitest";
import {
  PUBLIC_PROTOCOL_ERROR_BODY,
  describeMainError,
  makePublicIpcError,
  makePublicInputError,
  publicIpcErrorMessage,
} from "./public-error.js";
import { InputError, readAiSettingsSaveArgs } from "../shared/ipc.js";

describe("Main public error boundary", () => {
  it("只向 Renderer 返回稳定文案，不拼接底层路径", () => {
    const privatePath = String.raw`C:\Users\alice\AppData\Roaming\note-tools\books\secret`;
    const message = publicIpcErrorMessage("book:export");
    expect(message).toBe("导出失败，请检查目标位置是否可写");
    expect(message).not.toContain(privatePath);
    expect(PUBLIC_PROTOCOL_ERROR_BODY).toBe("internal error");
    const error = makePublicIpcError("book:export");
    expect(error.message).toBe(message);
    expect(error.stack).toBe(message);
  });

  it("Main 日志描述会脱敏常见凭据", () => {
    const described = describeMainError(
      new Error("token=abc123 password:open-sesame Authorization Bearer xyz.123"),
    );
    expect(described).toContain("token=[redacted]");
    expect(described).toContain("password:[redacted]");
    expect(described).toContain("Bearer [redacted]");
    expect(described).not.toContain("abc123");
    expect(described).not.toContain("open-sesame");
    expect(described).not.toContain("xyz.123");
  });
});

describe("describeMainError —— AI 密钥脱敏", () => {
  it("★ x-api-key 头形态", () => {
    const out = describeMainError(new Error("failed: x-api-key: sk-ant-api03-AbCdEf123456"));
    expect(out).not.toContain("sk-ant-api03-AbCdEf123456");
    expect(out).toContain("[redacted]");
  });

  it("★ 裸密钥（网关把整个请求回显进错误时，前面没有键名可匹配）", () => {
    for (const key of ["sk-ant-api03-LongSecretValue123", "sk-proj-AbCdEf0123456789"]) {
      const out = describeMainError(new Error(`upstream said: ${key} rejected`));
      expect(out, key).not.toContain(key);
      expect(out, key).toContain("sk-[redacted]");
    }
  });

  it("Bearer 与 api_key 两条老规则仍然有效", () => {
    const out = describeMainError(new Error("Bearer abc123 api_key=xyz789"));
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("xyz789");
  });

  it("不误伤正常文本", () => {
    expect(describeMainError(new Error("sk-1"))).toContain("sk-1"); // 太短，不像密钥
    expect(describeMainError(new Error("找不到章节"))).toContain("找不到章节");
  });
});

describe("★ 输入校验错误必须原样传给用户", () => {
  // 回归锁：从前 handleTrustedIpc 把**所有**异常都换成通道级固定文案，于是
  // AI 设置里无论填错哪个字段，用户看到的都是同一句「保存 AI 设置失败，请检查
  // 填写内容」——查不出是 Base URL 漏了 https://、还是模型名留空了，只能一个个试。
  //
  // 分界线：描述「渲染进程自己刚递来的参数」的错误可以外传；
  // 描述「主进程内部发生了什么」的错误不行。

  it("InputError 继承 TypeError——既是可辨识标记，也不打断既有断言", () => {
    const err = new InputError("模型名无效");
    expect(err).toBeInstanceOf(InputError);
    expect(err).toBeInstanceOf(TypeError);
    expect(err.name).toBe("InputError");
  });

  it("校验文案原样保留，用户才知道该改哪一个字段", () => {
    for (const message of [
      "Base URL 无效：必须是 https，或指向本机的 http",
      "模型名无效",
      "API key 无效",
    ]) {
      expect(makePublicInputError(message).message).toBe(message);
    }
  });

  it("★ 文案安全，但 stack 仍要抹掉——路径不能跟着走", () => {
    const error = makePublicInputError("模型名无效");
    expect(error.stack).toBe("模型名无效");
    expect(error.stack).not.toContain("\\");
    expect(error.stack).not.toContain("/");
  });

  it("超长文案封顶——防止将来有人把外部内容拼进校验消息", () => {
    expect(makePublicInputError("x".repeat(500)).message.length).toBe(200);
  });

  it("★ 真实校验器抛的就是 InputError，且不同错误给不同文案", () => {
    const grab = (args: unknown): Error => {
      try {
        readAiSettingsSaveArgs(args);
      } catch (err) {
        return err as Error;
      }
      throw new Error("预期抛错但没有");
    };

    const base = { protocol: "openai", apiKey: "sk-test", model: "deepseek-chat" };
    // 最常见的填错：漏了 scheme
    const noScheme = grab({ ...base, baseUrl: "api.deepseek.com/v1" });
    expect(noScheme).toBeInstanceOf(InputError);
    expect(noScheme.message).toContain("https");

    // 反证：模型名留空是另一条消息，用户能区分开
    const noModel = grab({ ...base, baseUrl: "https://api.deepseek.com/v1", model: "" });
    expect(noModel).toBeInstanceOf(InputError);
    expect(noModel.message).toBe("模型名无效");
    expect(noModel.message).not.toBe(noScheme.message);
  });

  it("★ 内部错误仍然遮蔽——放行校验错误不能把这条边界一起松掉", () => {
    const internal = new Error(
      String.raw`ENOENT: no such file, open 'C:\Users\me\books\x.epub'`,
    );
    expect(internal).not.toBeInstanceOf(InputError);
    const publicError = makePublicIpcError("ai:settings:save");
    expect(publicError.message).toBe("保存 AI 设置失败，请检查填写内容");
    expect(publicError.message).not.toContain("C:\\");
  });
});
