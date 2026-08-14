/** 代码高亮模块的公开入口。renderer 只认这一层，不直接 import 具体语言。 */

export type { LanguageSpec, LayoutKind, Token, TokenType } from "./types.js";
export { analyzeCode, tokenizeCode, LANGUAGES, GENERIC, MIN_CONFIDENCE } from "./registry.js";
export type { CodeAnalysis } from "./registry.js";
export { columnBucket, maxLineLength, detectLayout, looksColumnAligned, COLUMN_BUCKETS } from "./layout.js";
export { tokenizeGeneric } from "./generic.js";
