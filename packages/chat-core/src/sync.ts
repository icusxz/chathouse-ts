/**
 * Per-channel delta sync cursor and pagination state machine.
 * @internal
 */

export const MAX_SYNC_PAGES_PER_RECONNECT = 10;

export type SyncNextAction =
  | { action: "reset" }
  | {
      action: "next_page";
      sinceTimestampMs: bigint;
      cursorMessageId?: bigint;
      untilTimestampMs: bigint;
    }
  | { action: "complete"; syncTimestampMs: bigint };

export class ChannelSyncTracker {
  private readonly cursors = new Map<string, bigint | null>();
  private readonly hydratedChannels = new Set<string>();
  private readonly inFlightPages = new Map<string, number>();

  reset(): void {
    this.cursors.clear();
    this.hydratedChannels.clear();
    this.inFlightPages.clear();
  }

  clearChannel(channelId: string): void {
    this.cursors.set(channelId, null);
    this.hydratedChannels.delete(channelId);
    this.inFlightPages.delete(channelId);
  }

  markHydrated(channelId: string, initialServerTimestampMs?: bigint): void {
    this.hydratedChannels.add(channelId);
    if (!this.cursors.has(channelId)) {
      this.cursors.set(channelId, initialServerTimestampMs ?? null);
    } else if (
      initialServerTimestampMs !== undefined &&
      this.cursors.get(channelId) === null
    ) {
      this.cursors.set(channelId, initialServerTimestampMs);
    }
  }

  isHydrated(channelId: string): boolean {
    return this.hydratedChannels.has(channelId);
  }

  getHydratedChannelIds(): string[] {
    return Array.from(this.hydratedChannels);
  }

  getCursor(channelId: string): bigint | null {
    if (!this.hydratedChannels.has(channelId)) return null;
    return this.cursors.get(channelId) ?? null;
  }

  recordHeartbeatPong(
    serverTimestampMs: bigint,
    joinedChannelIds: ReadonlySet<string>,
  ): void {
    if (serverTimestampMs <= 0n) return;
    for (const channelId of joinedChannelIds) {
      if (!this.hydratedChannels.has(channelId)) continue;
      const prev = this.cursors.get(channelId);
      if (prev === undefined || prev === null || serverTimestampMs > prev) {
        this.cursors.set(channelId, serverTimestampMs);
      }
    }
  }

  beginSync(channelId: string): void {
    this.inFlightPages.set(channelId, 0);
  }

  onSyncResponse(
    channelId: string,
    resp: {
      resetRequired: boolean;
      syncTimestampMs: bigint;
      nextSinceTimestampMs?: bigint;
      nextCursorMessageId?: bigint;
    },
  ): SyncNextAction {
    if (resp.resetRequired) {
      this.clearChannel(channelId);
      return { action: "reset" };
    }

    const pagesSeen = (this.inFlightPages.get(channelId) ?? 0) + 1;
    if (resp.nextSinceTimestampMs !== undefined) {
      if (pagesSeen >= MAX_SYNC_PAGES_PER_RECONNECT) {
        this.clearChannel(channelId);
        return { action: "reset" };
      }
      this.inFlightPages.set(channelId, pagesSeen);
      return {
        action: "next_page",
        sinceTimestampMs: resp.nextSinceTimestampMs,
        cursorMessageId: resp.nextCursorMessageId,
        untilTimestampMs: resp.syncTimestampMs,
      };
    }

    this.inFlightPages.delete(channelId);
    this.hydratedChannels.add(channelId);
    const prev = this.cursors.get(channelId);
    const nextCursor =
      prev !== undefined && prev !== null && prev > resp.syncTimestampMs
        ? prev
        : resp.syncTimestampMs;
    this.cursors.set(channelId, nextCursor);
    return { action: "complete", syncTimestampMs: nextCursor };
  }

  snapshotCursors(): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    for (const [id, cursor] of this.cursors.entries()) {
      out[id] = cursor !== null ? cursor.toString() : null;
    }
    return out;
  }
}
