/**
 * AI 设置的持久化。
 *
 * ## 密钥怎么存
 *
 * API key 用 Electron 的 `safeStorage` 加密后落盘——Windows 走 DPAPI、
 * macOS 走 Keychain、Linux 走 libsecret/kwallet。密文以 base64 写进
 * `userData/ai-settings.json`。
 *
 * ⚠ **Linux 上没有可用 keyring 时，safeStorage 会回落到 `basic_text`，那等价于
 * 明文。** 本模块如实把这个状态报给 UI（`keyEncrypted: false`），由设置页明确
 * 告警——不能假装加密了。
 *
 * ## 密钥永不过桥
 *
 * `toView()` 是唯一允许递给渲染进程的形态：不含 apiKey，也不含完整 baseUrl
 * （只给 host——完整 URL 可能夹 `https://user:secret@host/` 形式的凭据）。
 */

import { app, safeStorage } from "electron";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import {
  baseUrlHostOf,
  stripUrlCredentials,
  DEFAULT_AI_AUTH_STYLE,
  isAiAuthStyle,
  type AiSettings,
  type AiSettingsView,
  type AiProtocol,
} from "../core/ai/index.js";
import { isAllowedAiBaseUrl, InputError } from "../shared/ipc.js";

const FILE_NAME = "ai-settings.json";
const STORE_VERSION = 1;

interface StoredShape {
  version?: number;
  protocol?: string;
  baseUrl?: string;
  model?: string;
  /** `x-api-key` / `bearer`。加这个字段之前存的文件没有它 */
  authStyle?: string;
  /** safeStorage 密文的 base64。**从不以明文形式落盘** */
  apiKeyEnc?: string;
}

function settingsFile(): string {
  return path.join(app.getPath("userData"), FILE_NAME);
}

/**
 * 密钥是不是真的被操作系统加密了。
 *
 * `getSelectedStorageBackend` 只在 Linux 上有意义（Electron 类型上标了
 * `@platform linux`），所以先按平台分流再问。
 */
export function keyEncryptionAvailable(): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false;
  if (process.platform !== "linux") return true;
  // Linux：没有 keyring 时会回落到 basic_text，那等价于明文
  return safeStorage.getSelectedStorageBackend() !== "basic_text";
}

/** 读取设置。任何失败都返回 null（视为未配置），绝不因为一个坏文件让应用起不来 */
export async function loadAiSettings(): Promise<AiSettings | null> {
  let raw: StoredShape;
  try {
    raw = JSON.parse(await fs.readFile(settingsFile(), "utf8")) as StoredShape;
  } catch {
    return null; // 没配过、或文件损坏
  }

  if (raw.version !== STORE_VERSION) return null;
  const protocol = readProtocol(raw.protocol);
  if (!protocol) return null;
  if (typeof raw.baseUrl !== "string" || typeof raw.model !== "string") return null;
  if (typeof raw.apiKeyEnc !== "string" || raw.apiKeyEnc === "") return null;

  // ⚠ 读取路径必须过与写入**同一道**闸。
  //
  // 从前这里只检查 `typeof === "string"`，于是 `isAllowedAiBaseUrl` 只守住了
  // 保存那一侧：`ai-settings.json` 是用户目录下一个普通 JSON 文件，手工改成
  // `http://evil.com`（或带 userinfo 的 URL）就能绕过全部校验，让 API key
  // 以明文发到任意主机。写入拦得住的，读取没有理由放行。
  //
  // 校验不过就视为未配置，让用户重填——而不是抛一个看不懂的错。
  if (!isAllowedAiBaseUrl(raw.baseUrl)) return null;

  let apiKey: string;
  try {
    apiKey = safeStorage.decryptString(Buffer.from(raw.apiKeyEnc, "base64"));
  } catch {
    // 换了机器 / 换了用户账户 / keyring 变了都会解不出来。
    // 视为未配置，让用户重填，而不是抛一个看不懂的错。
    return null;
  }

  return {
    protocol,
    baseUrl: raw.baseUrl,
    model: raw.model,
    apiKey,
    // ⚠ 缺这个字段 = 加它之前存的旧配置，那时的行为恰恰就是只发 X-Api-Key。
    // 回落到 DEFAULT_AI_AUTH_STYLE，老用户升级后行为逐字不变。
    // 值非法（手工改坏）也一样回落，而不是让整份配置作废。
    authStyle: isAiAuthStyle(raw.authStyle) ? raw.authStyle : DEFAULT_AI_AUTH_STYLE,
  };
}

/** 写入设置。走与 reading-state 同款的 candidate + fsync + rename 原子写 */
export async function saveAiSettings(settings: AiSettings): Promise<void> {
  // ⚠ 先问一句再加密。`safeStorage.encryptString` 在后端不可用时会直接抛错，
  // 而那个异常经过 IPC 边界只会变成一句「保存 AI 设置失败，请检查填写内容」——
  // 用户会以为是自己填错了，然后把每个字段都试一遍也修不好。
  // 这里换成一句说得清的话，走 InputError 原样传到界面上。
  if (!safeStorage.isEncryptionAvailable()) {
    throw new InputError(
      "当前系统无法加密存储密钥，保存已中止。Linux 上请先安装 gnome-keyring 或 kwallet 再重开应用。",
    );
  }

  const dir = app.getPath("userData");
  await fs.mkdir(dir, { recursive: true });

  const payload: StoredShape = {
    version: STORE_VERSION,
    protocol: settings.protocol,
    baseUrl: settings.baseUrl,
    model: settings.model,
    authStyle: settings.authStyle,
    apiKeyEnc: safeStorage.encryptString(settings.apiKey).toString("base64"),
  };

  const file = path.join(dir, FILE_NAME);
  const candidate = path.join(dir, `.${FILE_NAME}.${process.pid}.${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(candidate, "wx");
    await handle.writeFile(JSON.stringify(payload, null, 2), "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(candidate, file);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(candidate, { force: true }).catch(() => {});
  }
}

export async function clearAiSettings(): Promise<void> {
  await fs.rm(settingsFile(), { force: true }).catch(() => {});
}

/**
 * 唯一允许递给渲染进程的形态。
 *
 * **不含 apiKey**——这条有测试锁着，任何时候都不能松。
 *
 * baseUrl 是**完整回传**的（见 `AiSettingsView.baseUrl` 的说明）：只给 host
 * 会让设置页无法无损回填，用户重开一次设置就把 `/v1` 和 http scheme 丢掉。
 * 凭据风险由写入校验 + 读取校验 + 这里的出口剥离三道挡住。
 */
export function toView(settings: AiSettings | null): AiSettingsView {
  if (!settings) {
    return {
      configured: false,
      protocol: "anthropic",
      baseUrl: "",
      baseUrlHost: "",
      model: "",
      authStyle: DEFAULT_AI_AUTH_STYLE,
      keyEncrypted: keyEncryptionAvailable(),
    };
  }
  const baseUrl = stripUrlCredentials(settings.baseUrl);
  return {
    configured: true,
    protocol: settings.protocol,
    baseUrl,
    baseUrlHost: baseUrlHostOf(baseUrl),
    model: settings.model,
    authStyle: settings.authStyle,
    keyEncrypted: keyEncryptionAvailable(),
  };
}

function readProtocol(value: unknown): AiProtocol | null {
  return value === "anthropic" || value === "openai" ? value : null;
}
