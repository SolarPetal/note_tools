/**
 * Renderer-side pending write barrier.
 *
 * Main process owns the real book mutex; this tracker answers a different
 * question: may the iframe reload this chapter yet?  Waiting for the latest
 * save (success or rollback) prevents loading stale XHTML while an IPC write
 * is still in flight.
 */
export class ChapterWriteTracker {
  private readonly pending = new Map<string, Promise<void>>();

  track<T>(bookId: string, chapterPath: string, operation: Promise<T>): Promise<T> {
    const key = chapterKey(bookId, chapterPath);
    const settled = operation.then(
      () => undefined,
      () => undefined,
    );
    this.pending.set(key, settled);
    void settled.then(() => {
      if (this.pending.get(key) === settled) this.pending.delete(key);
    });
    return operation;
  }

  async wait(bookId: string, chapterPath: string): Promise<void> {
    await this.pending.get(chapterKey(bookId, chapterPath));
  }

  has(bookId: string, chapterPath: string): boolean {
    return this.pending.has(chapterKey(bookId, chapterPath));
  }
}

function chapterKey(bookId: string, chapterPath: string): string {
  return `${bookId}\0${chapterPath}`;
}
