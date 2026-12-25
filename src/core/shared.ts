import { cancelled } from './errors';

/** Stops waiting when the caller cancels. The work itself goes on, because others may need it. */
export function untilCancelled<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(cancelled());
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** Lets several callers wait for one piece of work. It is aborted only once none of them wants it any more. */
export class SharedWork<T> {
  private readonly running = new Map<string, { promise: Promise<T>; abort: AbortController; waiting: number }>();

  run(key: string, start: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(cancelled());
    let job = this.running.get(key);
    if (!job) {
      const abort = new AbortController();
      const promise = start(abort.signal).finally(() => {
        if (this.running.get(key)?.abort === abort) this.running.delete(key);
      });
      promise.catch(() => undefined);
      this.running.set(key, (job = { promise, abort, waiting: 0 }));
    }
    const mine = job;
    mine.waiting++;
    return new Promise<T>((resolve, reject) => {
      const leave = () => {
        reject(cancelled());
        if (--mine.waiting > 0) return;
        if (this.running.get(key) === mine) this.running.delete(key);
        mine.abort.abort();
      };
      signal?.addEventListener('abort', leave, { once: true });
      mine.promise.then(resolve, reject).finally(() => signal?.removeEventListener('abort', leave));
    });
  }
}

/** Runs at most `limit` jobs at a time, lowest `order` first. */
export class Gate {
  private active = 0;
  private readonly queue: { order: number; go: () => void }[] = [];
  constructor(private readonly limit: number) {}

  async run<T>(order: number, job: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((go) => {
        const at = this.queue.findIndex((q) => q.order > order);
        this.queue.splice(at < 0 ? this.queue.length : at, 0, { order, go });
      });
    } else this.active++;
    try {
      return await job();
    } finally {
      const next = this.queue.shift();
      if (next) next.go(); // hands its place over
      else this.active--;
    }
  }
}
