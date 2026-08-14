/**
 * 大型真书压测的样本路径。
 *
 * ## ⚠ 只认环境变量，绝不设默认路径
 *
 * 这里曾经写死过一个开发者本机的绝对路径当 fallback（`E:/…某本书.epub`）。
 * 后果有三层，而且层层递进：
 *
 *   1. README 与 DESIGN.md 都声明「大型真书只作为 optional stress test，
 *      不是 CI 的前置条件」——但在那台机器上它**默认全开**，文档与实现不符；
 *   2. 一本 7.7 MB / 178 章的书被 7 个测试文件并发反复解包到临时目录，
 *      Windows 上文件系统争用导致大面积偶发失败（实测一次 14 条）；
 *   3. 于是**绿了不敢信、红了分不清**——真实回归被淹没在噪声里，
 *      这比没有这些测试更糟。
 *
 * 同一个常量散在 7 个文件里，也意味着它是 7 个各自漂移的点。现在只有这一份。
 *
 * 需要跑真书压测时（PowerShell）：
 *
 * ```powershell
 * $env:NOTE_TOOLS_SAMPLE_EPUB="D:\Books\sample.epub"
 * npm test
 * Remove-Item Env:NOTE_TOOLS_SAMPLE_EPUB
 * ```
 */

import { existsSync } from "node:fs";

/** 未设置环境变量时是空串——空串不是合法路径，`hasSample` 自然为 false */
export const SAMPLE_EPUB: string = process.env.NOTE_TOOLS_SAMPLE_EPUB ?? "";

/** 真书测试的开关。`describe.skipIf(!hasSample)` 用它 */
export const hasSample: boolean = SAMPLE_EPUB !== "" && existsSync(SAMPLE_EPUB);
