/**
 * 单章保存事务。
 *
 * 调用方应使用 runBookExclusive(meta.id, ...) 把它和同一本书的导出/保存串行化。
 * 本模块只负责一次提交：先准备同目录 candidate，替换章节，再重建并原子保存索引；
 * 替换章节之后任一步失败，都会尝试把旧 XHTML 原子恢复。
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { BookMeta } from "../core/library/library.js";
import { assertMarkedBodyUnchanged } from "../core/epub/integrity.js";
import { toWorkspacePath } from "../core/epub/paths.js";
import {
  refreshStoreFromWorkspace,
  type Annotation,
} from "../core/annotate/store.js";

export interface ChapterSaveInput {
  chapterPath: string;
  xhtml: string;
}

export interface ChapterSaveResult {
  count: number;
  annotations: Annotation[];
  warnings: string[];
}

export class ChapterSaveRollbackError extends Error {
  readonly originalError: unknown;
  readonly rollbackError: unknown;

  constructor(originalError: unknown, rollbackError: unknown) {
    super(
      `保存章节失败，且旧 XHTML 回滚失败；工作副本可能处于不一致状态。` +
        `\n保存错误：${errorMessage(originalError)}` +
        `\n回滚错误：${errorMessage(rollbackError)}`,
      { cause: new AggregateError([originalError, rollbackError]) },
    );
    this.name = "ChapterSaveRollbackError";
    this.originalError = originalError;
    this.rollbackError = rollbackError;
  }
}

export async function saveChapterTransactional(
  meta: BookMeta,
  input: ChapterSaveInput,
): Promise<ChapterSaveResult> {
  const chapter = meta.chapters.find((candidate) => candidate.path === input.chapterPath);
  if (!chapter) throw new Error("章节不属于这本书");

  const chapterFile = toWorkspacePath(meta.root, chapter.path);
  const previousXhtml = await fs.readFile(chapterFile, "utf8");
  const check = assertMarkedBodyUnchanged(previousXhtml, input.xhtml);
  if (!check.ok) {
    throw new Error(`拒绝保存：正文被改动了\n${check.detail}`);
  }

  const candidate = await writeSameDirectoryCandidate(chapterFile, input.xhtml, "save");
  let chapterReplaced = false;
  try {
    await fs.rename(candidate, chapterFile);
    chapterReplaced = true;

    const { annotations, warnings } = await refreshStoreFromWorkspace(
      meta.root,
      meta.opfPath,
      path.join(meta.bookDir, "index.json"),
      meta.fingerprint,
    );
    return { count: annotations.length, annotations, warnings };
  } catch (err) {
    if (!chapterReplaced) throw err;
    try {
      await replaceTextAtomically(chapterFile, previousXhtml, "rollback");
    } catch (rollbackError) {
      throw new ChapterSaveRollbackError(err, rollbackError);
    }
    throw err;
  } finally {
    await fs.rm(candidate, { force: true }).catch(() => {});
  }
}

async function replaceTextAtomically(target: string, text: string, label: string): Promise<void> {
  const candidate = await writeSameDirectoryCandidate(target, text, label);
  try {
    await fs.rename(candidate, target);
  } finally {
    await fs.rm(candidate, { force: true }).catch(() => {});
  }
}

async function writeSameDirectoryCandidate(
  target: string,
  text: string,
  label: string,
): Promise<string> {
  const candidate = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${label}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(candidate, "wx");
    await handle.writeFile(text, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    return candidate;
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(candidate, { force: true }).catch(() => {});
    throw err;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
