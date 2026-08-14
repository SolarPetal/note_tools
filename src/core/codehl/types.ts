/**
 * 代码高亮的公共类型。
 *
 * ## 为什么要有这一层
 *
 * 最初的实现只有一个 `BlockKind` 枚举（java / shell / output / plain），把**三件
 * 互不相干的事**揉成了一个值：
 *
 *   | kind     | 语言   | 排版   | 着色   |
 *   |----------|--------|--------|--------|
 *   | java     | Java   | 折行   | Java   |
 *   | shell    | Shell  | 保列   | Shell  |
 *   | output   | 无     | 保列   | 无     |
 *   | plain    | 未知   | 折行   | 无     |
 *
 * 于是「语言是 SQL、但这段是结果集表格所以要保列」这种组合根本表达不了，
 * 换一本 MySQL 的书体验就会崩。这里把三者拆开，各自独立演进。
 */

/**
 * Token 类型。`null` **在联合类型里面**，不是可选字段——普通文本用
 * `{ type: null, text }` 表示，token 流因此是全覆盖的。
 *
 * 这是整个模块唯一的硬不变量：`tokens.map(t => t.text).join("") === src`。
 * 标注是烧进原书 XHTML 的，token 流少一个字符，用户划过的重点就全部错位。
 */
export type TokenType =
  /** 关键字 */
  | "kw"
  /** 字面量（true / false / null / NULL…） */
  | "lit"
  /** 字符串、字符、模板串、反引号标识符 */
  | "str"
  /** 注释 */
  | "cmt"
  /** 数字 */
  | "num"
  /** 注解 / 装饰器（@Override） */
  | "ann"
  /** 类型名（首字母大写的标识符） */
  | "type"
  /** 行首缩进，供 CSS 压缩显示宽度 */
  | "ind"
  /** shell 提示符本体（`[user@host ~]$`） */
  | "prompt"
  /** 提示符或管道之后的命令词 */
  | "cmd"
  /** `-x` / `--long` 形式的选项 */
  | "flag"
  /** 普通文本 */
  | null;

export interface Token {
  type: TokenType;
  text: string;
}

/**
 * 排版策略，**与语言正交**。
 *
 * - `wrap`：代码，长行折行，绝不出横向滚动条
 * - `columns`：终端输出 / 结果集表格，列对齐本身就是内容，靠字号自适应装下长行
 */
export type LayoutKind = "wrap" | "columns";

/** 一种语言的完整定义 */
export interface LanguageSpec {
  readonly id: string;
  /** 显示名，用于 class 后缀与调试 */
  readonly label: string;
  /**
   * 是否产出 `ind` token。
   *
   * `.nt-d-ind` 用负字距把空格压成半宽，那是给代码缩进准备的。终端输出的列对齐
   * 靠空格撑，压一下就全错位——所以终端类语言必须声明 `false`，并由共享测试套餐
   * 强制校验它真的一个 `ind` 都不产出。
   */
  readonly indent: boolean;
  /**
   * 置信度打分，0~1。
   *
   * 打分制取代了原来的「谁的分支写在前面谁赢」——那种短路让 vmstat 差点被 shell
   * 抢走、让一行折行泛型就能把整块 Java 拖进 shell。
   */
  detect(text: string, lines: readonly string[]): number;
  tokenize(src: string): Token[];
}
