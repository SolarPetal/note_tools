/**
 * Main -> Renderer 的错误边界。
 *
 * Node/fs/core 的原始错误经常包含绝对路径。详细信息只写 Main 日志，
 * IPC 对外只返回稳定文案，避免把书库和用户目录结构暴露给 Renderer。
 */

export const PUBLIC_PROTOCOL_ERROR_BODY = "internal error";

const IPC_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  "book:pickAndOpen": "无法打开 EPUB，请确认文件完整且格式受支持",
  "book:list": "无法读取书库，请重试",
  "book:openById": "无法打开这本书，请重试",
  "book:export": "导出失败，请检查目标位置是否可写",
  "chapter:save": "保存失败，已撤销本次标注，请重试",
  "annotations:list": "无法读取标注，请重试",
  "state:load": "无法读取阅读进度",
  "state:save": "无法保存阅读进度",
  "external:open": "无法打开外部链接",
  "ai:settings:get": "读取 AI 设置失败",
  "ai:settings:save": "保存 AI 设置失败，请检查填写内容",
  "ai:settings:clear": "清除 AI 设置失败",
  "ai:ask": "提问失败，请检查 AI 设置",
});

export function publicIpcErrorMessage(channel: string): string {
  return IPC_MESSAGES[channel] ?? "操作失败，请重试";
}

/** 即便运行时选择序列化 stack，也不能把 Main 的绝对路径带过边界。 */
export function makePublicIpcError(channel: string): Error {
  const message = publicIpcErrorMessage(channel);
  const error = new Error(message);
  error.stack = message;
  return error;
}

/**
 * 输入校验失败的对外错误：**原样保留文案**。
 *
 * 通道级的固定文案是给内部错误准备的（fs / 解析 / 未知异常那类，它们的原始
 * message 常带绝对路径）。输入校验错误是另一回事——它描述的是渲染进程自己刚
 * 递过来的参数，不含路径、凭据或书库信息，而且**正是用户修正输入所必需的**。
 *
 * 一律遮蔽造成过真实的可用性问题：AI 设置里无论填错哪个字段，用户看到的都是
 * 同一句「保存 AI 设置失败，请检查填写内容」，查不出是 Base URL 漏了 `https://`
 * 还是模型名留空了——只能一个个试。
 *
 * ⚠ stack 仍然抹掉：文案是安全的，调用栈里的文件路径不是。
 */
export function makePublicInputError(message: string): Error {
  const safe = message.slice(0, MAX_PUBLIC_INPUT_MESSAGE);
  const error = new Error(safe);
  error.stack = safe;
  return error;
}

/** 校验文案都是手写的短句；封顶是防止将来有人把外部内容拼进去 */
const MAX_PUBLIC_INPUT_MESSAGE = 200;

/**
 * 从任意文本里抹掉常见凭据形态。
 *
 * ⚠ 不只给日志用。**任何要离开主进程的文本都该过这一道**——包括 provider
 * `yield` 出来的错误 chunk：那条路径不经过 catch，也就绕开了 `describeMainError`，
 * 而 OpenAI 兼容适配器会把网关返回的 `error.message` 截 200 字拼进去。有些网关
 * 会把整个请求（含 `Authorization`）原样回显在错误里，那就等于把 key 送进渲染进程。
 */
export function redactSecrets(raw: string): string {
  return raw
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(
      /((?:api[_-]?key|token|secret|password)\s*[=:]\s*)[^\s,;]+/gi,
      "$1[redacted]",
    )
    // HTTP 头形态：`x-api-key: sk-...`。上面那条只认 `api_key` / `api-key`，
    // 认不出带 `x-` 前缀的头名，而 Anthropic 用的正是这个头。
    .replace(/\b(x-api-key\s*[=:]\s*)[^\s,;]+/gi, "$1[redacted]")
    // 裸密钥形态：有些网关会把整个请求原样回显进错误里，那时密钥前面没有任何
    // 键名可供上面几条匹配。按前缀直接打掉。
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-[redacted]");
}

/** 日志保留诊断信息，但常见凭据必须脱敏。 */
export function describeMainError(error: unknown): string {
  const raw = error instanceof Error
    ? `${error.name}: ${error.message}`
    : String(error);
  return redactSecrets(raw);
}
