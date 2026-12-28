import { ChatHouseError } from "@chathouse/shared";

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_COOLDOWN_MS = 1_200;
const DEFAULT_MAX_COOLDOWN_MS = 6_000;

interface QueuedTask<T> {
  key?: string;
  run: () => Promise<T>;
  attempt: number;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

/**
 * Paced background task queue so background sync and pagination never contend
 * with interactive foreground actions.
 * @internal
 */
export class BackgroundQueryScheduler {
  private readonly spacingMs: number;
  private readonly maxRetries: number;
  private readonly queue: Array<QueuedTask<unknown>> = [];
  private readonly pendingByKey = new Map<string, Promise<unknown>>();
  private running = false;
  private cooldownUntil = 0;
  private waitTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  constructor(options?: { spacingMs?: number; maxRetries?: number }) {
    this.spacingMs = Math.max(0, options?.spacingMs ?? 250);
    this.maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;
  }

  /**
   * Schedules a background query task. If `key` is provided and an identical task is
   * already queued or in-flight, returns that existing `Promise<T>` so callers always
   * receive the real resolved value (never `undefined`).
   */
  schedule<T>(run: () => Promise<T>, key?: string): Promise<T> {
    if (this.destroyed) {
      return Promise.reject(
        new ChatHouseError({
          code: "ABORTED",
          message: "ChatClient has been destroyed.",
        }),
      );
    }

    if (key) {
      const existing = this.pendingByKey.get(key);
      if (existing) {
        return existing as Promise<T>;
      }
    }

    const promise = new Promise<T>((resolve, reject) => {
      this.queue.push({
        key,
        run,
        attempt: 0,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      if (!this.running) {
        void this.pump();
      }
    });

    if (key) {
      this.pendingByKey.set(key, promise);
      void promise
        .finally(() => {
          if (this.pendingByKey.get(key) === promise) {
            this.pendingByKey.delete(key);
          }
        })
        .catch(() => {});
    }

    return promise;
  }

  /** Cancels all pending queued tasks (e.g. on socket disconnect or logout). */
  clear(reason = "Background queue cleared"): void {
    if (this.waitTimer !== null) {
      clearTimeout(this.waitTimer);
      this.waitTimer = null;
    }
    const err = new ChatHouseError({
      code: "ABORTED",
      message: reason,
    });
    while (this.queue.length > 0) {
      const task = this.queue.shift()!;
      if (task.key) this.pendingByKey.delete(task.key);
      task.reject(err);
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.clear("ChatClient destroyed");
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      while (!this.destroyed && this.queue.length > 0) {
        const now = Date.now();
        if (this.cooldownUntil > now) {
          await this.sleep(this.cooldownUntil - now);
          if (this.destroyed) break;
        }

        const task = this.queue.shift();
        if (!task) break;

        try {
          const result = await task.run();
          task.resolve(result);
        } catch (err) {
          const isRateLimited =
            err instanceof ChatHouseError && err.code === "RATE_LIMITED";

          if (
            isRateLimited &&
            task.attempt < this.maxRetries &&
            !this.destroyed
          ) {
            const backoff = Math.min(
              DEFAULT_MAX_COOLDOWN_MS,
              DEFAULT_BASE_COOLDOWN_MS * 2 ** task.attempt,
            );
            const jittered = Math.round(backoff * (0.8 + Math.random() * 0.4));
            this.cooldownUntil = Date.now() + jittered;
            task.attempt += 1;
            this.queue.unshift(task);
            continue;
          }

          task.reject(err);
        }

        if (this.spacingMs > 0 && this.queue.length > 0 && !this.destroyed) {
          await this.sleep(this.spacingMs);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.waitTimer = setTimeout(() => {
        this.waitTimer = null;
        resolve();
      }, ms);
    });
  }
}
