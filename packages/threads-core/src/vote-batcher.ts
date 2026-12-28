import type { VoteValue } from "./types";

const MAX_VOTE_LOOKUP_IDS = 100;

export interface VoteHydrationCallbacks {
  fetchMyVotes: (
    threadId: string,
    commentIds: string[],
  ) => Promise<Record<string, VoteValue>>;
  onHydrated: (
    threadId: string,
    commentIds: string[],
    votes: Record<string, VoteValue>,
  ) => void;
  onError?: (err: unknown) => void;
}

/**
 * Groups visible comment IDs per thread into chunked vote lookup requests
 * so expanding nested comment trees avoids redundant N+1 requests.
 * @internal
 */
export class VoteHydrationBatcher {
  private readonly callbacks: VoteHydrationCallbacks;
  private readonly windowMs: number;

  private readonly hydratedIds = new Set<string>();
  private readonly pendingByThread = new Map<string, Set<string>>();
  private readonly inFlightIds = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(callbacks: VoteHydrationCallbacks, windowMs = 10) {
    this.callbacks = callbacks;
    this.windowMs = windowMs;
  }

  /** Marks a comment ID as already known locally (e.g. just voted by the user). */
  markKnown(commentId: string): void {
    this.hydratedIds.add(commentId);
  }

  /** Schedules `commentIds` for batched vote lookup unless already known or in-flight. */
  schedule(threadId: string, commentIds: readonly string[]): void {
    let pending = this.pendingByThread.get(threadId);
    let added = false;

    for (const id of commentIds) {
      if (!id || this.hydratedIds.has(id) || this.inFlightIds.has(id)) continue;
      if (!pending) {
        pending = new Set();
        this.pendingByThread.set(threadId, pending);
      }
      if (!pending.has(id)) {
        pending.add(id);
        added = true;
      }
    }

    if (!added) return;
    if (this.timers.has(threadId)) return;

    const timer = setTimeout(() => {
      this.timers.delete(threadId);
      void this.flushThread(threadId);
    }, this.windowMs);
    this.timers.set(threadId, timer);
  }

  async flushThread(threadId: string): Promise<void> {
    const existingTimer = this.timers.get(threadId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.timers.delete(threadId);
    }

    const pending = this.pendingByThread.get(threadId);
    if (!pending || pending.size === 0) return;
    this.pendingByThread.delete(threadId);

    const ids = Array.from(pending).filter(
      (id) => !this.hydratedIds.has(id) && !this.inFlightIds.has(id),
    );
    if (ids.length === 0) return;

    for (const id of ids) this.inFlightIds.add(id);

    for (let i = 0; i < ids.length; i += MAX_VOTE_LOOKUP_IDS) {
      const chunk = ids.slice(i, i + MAX_VOTE_LOOKUP_IDS);
      try {
        const votes = await this.callbacks.fetchMyVotes(threadId, chunk);
        for (const id of chunk) {
          this.inFlightIds.delete(id);
          this.hydratedIds.add(id);
        }
        this.callbacks.onHydrated(threadId, chunk, votes);
      } catch (err) {
        for (const id of chunk) {
          this.inFlightIds.delete(id);
        }
        this.callbacks.onError?.(err);
      }
    }
  }

  hydratedCount(): number {
    return this.hydratedIds.size;
  }

  destroy(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.pendingByThread.clear();
    this.inFlightIds.clear();
    this.hydratedIds.clear();
  }
}
