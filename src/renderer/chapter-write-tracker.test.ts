import { describe, expect, it } from "vitest";
import { ChapterWriteTracker } from "./chapter-write-tracker.js";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("ChapterWriteTracker", () => {
  it("同章 reload 会等保存成功后再继续", async () => {
    const tracker = new ChapterWriteTracker();
    const write = deferred<number>();
    tracker.track("book", "Text/a.xhtml", write.promise);

    let loaded = false;
    const waiting = tracker.wait("book", "Text/a.xhtml").then(() => {
      loaded = true;
    });
    await Promise.resolve();
    expect(loaded).toBe(false);

    write.resolve(1);
    await waiting;
    expect(loaded).toBe(true);
    expect(tracker.has("book", "Text/a.xhtml")).toBe(false);
  });

  it("保存失败也要等回滚完成后放行，且 wait 自身不传播失败", async () => {
    const tracker = new ChapterWriteTracker();
    const write = deferred<void>();
    const original = tracker.track("book", "Text/a.xhtml", write.promise);
    const waiting = tracker.wait("book", "Text/a.xhtml");

    write.reject(new Error("rollback complete"));
    await expect(original).rejects.toThrow("rollback complete");
    await expect(waiting).resolves.toBeUndefined();
    expect(tracker.has("book", "Text/a.xhtml")).toBe(false);
  });

  it("只等待同章最新写入，不阻塞其他书或章节", async () => {
    const tracker = new ChapterWriteTracker();
    const first = deferred<void>();
    const latest = deferred<void>();
    tracker.track("book", "Text/a.xhtml", first.promise);
    tracker.track("book", "Text/a.xhtml", latest.promise);

    await expect(tracker.wait("book", "Text/b.xhtml")).resolves.toBeUndefined();
    await expect(tracker.wait("other", "Text/a.xhtml")).resolves.toBeUndefined();

    first.resolve();
    await Promise.resolve();
    expect(tracker.has("book", "Text/a.xhtml")).toBe(true);
    latest.resolve();
    await tracker.wait("book", "Text/a.xhtml");
    expect(tracker.has("book", "Text/a.xhtml")).toBe(false);
  });
});
