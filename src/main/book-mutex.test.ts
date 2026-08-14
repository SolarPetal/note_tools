import { describe, expect, it } from "vitest";
import { runBookExclusive } from "./book-mutex.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("runBookExclusive", () => {
  it("同一本书严格串行", async () => {
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const events: string[] = [];

    const first = runBookExclusive("book-a", async () => {
      events.push("first:start");
      firstStarted.resolve();
      await releaseFirst.promise;
      events.push("first:end");
    });
    await firstStarted.promise;

    const second = runBookExclusive("book-a", () => {
      events.push("second:start");
    });
    await Promise.resolve();
    expect(events).toEqual(["first:start"]);

    releaseFirst.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second:start"]);
  });

  it("不同书可以并行", async () => {
    const aStarted = deferred();
    const bStarted = deferred();
    const release = deferred();

    const a = runBookExclusive("book-a", async () => {
      aStarted.resolve();
      await release.promise;
      return "a";
    });
    const b = runBookExclusive("book-b", async () => {
      bStarted.resolve();
      await release.promise;
      return "b";
    });

    await Promise.all([aStarted.promise, bStarted.promise]);
    release.resolve();
    await expect(Promise.all([a, b])).resolves.toEqual(["a", "b"]);
  });

  it("前项失败不会毒死后续队列", async () => {
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const events: string[] = [];

    const first = runBookExclusive("book-a", async () => {
      events.push("first");
      firstStarted.resolve();
      await releaseFirst.promise;
      throw new Error("boom");
    });
    await firstStarted.promise;
    const second = runBookExclusive("book-a", () => {
      events.push("second");
      return 42;
    });

    releaseFirst.resolve();
    const [failed, succeeded] = await Promise.allSettled([first, second]);
    expect(failed).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: "boom" }) });
    expect(succeeded).toEqual({ status: "fulfilled", value: 42 });
    expect(events).toEqual(["first", "second"]);
  });

  it("action 可以同步返回，空 key 会被拒绝", async () => {
    await expect(runBookExclusive("book-a", () => 7)).resolves.toBe(7);
    await expect(runBookExclusive("", () => 1)).rejects.toThrow(/bookId/);
  });
});
