/**
 * 进程内按 book id 串行执行写操作。
 *
 * action 的结果不进入队列尾链：即使前一个 action 失败，后续任务仍会被唤醒。
 * 不同 book id 使用不同尾链，因此可以并行。
 */

const tails = new Map<string, Promise<void>>();

export async function runBookExclusive<T>(
  bookId: string,
  action: () => T | Promise<T>,
): Promise<T> {
  if (bookId.length === 0) throw new TypeError("bookId 不能为空");

  const previous = tails.get(bookId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  tails.set(bookId, tail);

  await previous;
  try {
    return await action();
  } finally {
    release();
    if (tails.get(bookId) === tail) tails.delete(bookId);
  }
}
