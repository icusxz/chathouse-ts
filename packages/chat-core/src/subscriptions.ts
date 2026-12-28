import { ChatHouseError } from "@chathouse/shared";
import { classifyProtocolError } from "@chathouse/shared/internal";
import {
  ACTIVE_EVENT_EXCLUSIONS,
  BACKGROUND_EVENT_EXCLUSIONS,
  INBOX_EVENT_EXCLUSIONS,
  type ChannelEventExclusions,
  type SubscriptionMode,
} from "./types";

const MAX_JOIN_BATCH_SIZE = 100;
const BATCH_FLUSH_DELAY_MS = 16;
const EPHEMERAL_RPC_LEASE_TTL_MS = 5_000;

export interface JoinChannelBatchResult {
  channelId: string;
  errorCode?: number;
}

export interface SubscriptionWireOps {
  isConnected: () => boolean;
  joinChannel: (
    channelId: string,
    exclusions: Required<ChannelEventExclusions>,
  ) => Promise<void>;
  joinChannels: (
    channelIds: string[],
    exclusions: Required<ChannelEventExclusions>,
  ) => Promise<JoinChannelBatchResult[]>;
  leaveChannel: (channelId: string) => Promise<void>;
}

function resolveModeExclusions(
  mode: Exclude<SubscriptionMode, "manual">,
): Required<ChannelEventExclusions> {
  if (mode === "active") return { ...ACTIVE_EVENT_EXCLUSIONS };
  if (mode === "inbox") return { ...INBOX_EVENT_EXCLUSIONS };
  if (mode === "background") return { ...BACKGROUND_EVENT_EXCLUSIONS };
  return {
    typing: Boolean(mode.custom.typing),
    presence: Boolean(mode.custom.presence),
    readReceipts: Boolean(mode.custom.readReceipts),
    deliveryReceipts: Boolean(mode.custom.deliveryReceipts),
    reactions: Boolean(mode.custom.reactions),
    channelActivity: Boolean(mode.custom.channelActivity),
  };
}

function exclusionsEqual(
  a: Required<ChannelEventExclusions>,
  b: Required<ChannelEventExclusions>,
): boolean {
  return (
    a.typing === b.typing &&
    a.presence === b.presence &&
    a.readReceipts === b.readReceipts &&
    a.deliveryReceipts === b.deliveryReceipts &&
    a.reactions === b.reactions &&
    a.channelActivity === b.channelActivity
  );
}

function exclusionsKey(e: Required<ChannelEventExclusions>): string {
  return `${+e.typing}${+e.presence}${+e.readReceipts}${+e.deliveryReceipts}${+e.reactions}${+e.channelActivity}`;
}

interface LeaseRecord {
  id: number;
  channelId: string;
  mode: Exclude<SubscriptionMode, "manual">;
  exclusions: Required<ChannelEventExclusions>;
}

/**
 * Ref-counted channel subscription coordinator.
 *
 * Manages active, inbox, and background channel subscriptions, batches rapid
 * join requests, guarantees join-before-RPC ordering, and applies a brief release
 * grace window to avoid unnecessary reconnect churn during rapid mount/unmount cycles.
 * @internal
 */
export class SubscriptionCoordinator {
  private readonly wire: SubscriptionWireOps;
  private readonly releaseGraceMs: number;

  private nextLeaseId = 1;
  private readonly leasesById = new Map<number, LeaseRecord>();
  private readonly leasesByChannel = new Map<string, Set<number>>();
  private readonly pendingReleaseTimers = new Map<
    number,
    ReturnType<typeof setTimeout>
  >();
  /** Auto-expiring temporary leases acquired by `ensureJoined()` for unleased RPC targets. */
  private readonly ephemeralRpcLeases = new Map<
    string,
    { release: () => void; timer: ReturnType<typeof setTimeout> }
  >();

  /** What the server currently believes we are joined to (reset on socket disconnect). */
  private readonly serverJoined = new Map<
    string,
    Required<ChannelEventExclusions>
  >();
  /** Last per-channel join error observed during the most recent flush. */
  private readonly lastJoinErrors = new Map<string, ChatHouseError>();
  private readonly dirtyChannels = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushInFlight: Promise<void> | null = null;
  private flushRequestedAgain = false;
  private tabDowngraded = false;

  constructor(wire: SubscriptionWireOps, releaseGraceMs = 50) {
    this.wire = wire;
    this.releaseGraceMs = releaseGraceMs;
  }

  /**
   * Acquires a subscription lease on `channelId`. Calling the returned release function
   * decrements the ref-count after `releaseGraceMs` and downgrades or leaves if needed.
   */
  acquire(channelId: string, mode: SubscriptionMode): () => void {
    if (mode === "manual") {
      return () => {};
    }

    const id = this.nextLeaseId++;
    const record: LeaseRecord = {
      id,
      channelId,
      mode,
      exclusions: resolveModeExclusions(mode),
    };
    this.leasesById.set(id, record);

    let set = this.leasesByChannel.get(channelId);
    if (!set) {
      set = new Set();
      this.leasesByChannel.set(channelId, set);
    }
    set.add(id);
    this.markDirty(channelId);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.releaseGraceMs <= 0) {
        this.finalizeRelease(id);
        return;
      }
      const timer = setTimeout(() => {
        this.pendingReleaseTimers.delete(id);
        this.finalizeRelease(id);
      }, this.releaseGraceMs);
      this.pendingReleaseTimers.set(id, timer);
    };
  }

  /** Acquires leases for multiple channels in one micro-batched `JoinChannels` burst. */
  acquireMany(
    channelIds: readonly string[],
    mode: SubscriptionMode,
  ): () => void {
    const releases = channelIds.map((id) => this.acquire(id, mode));
    return () => {
      for (const rel of releases) rel();
    };
  }

  /**
   * Join-readiness barrier for channel-scoped RPCs (`FetchMessages`, `SendMessage`,
   * `ForwardMessage`, `SyncChannel`, `FetchChannelMembers`, etc.).
   *
   * Immediately resolves if all `channelIds` are already confirmed in `serverJoined`.
   * Otherwise flushes pending joins (acquiring a `"background"` lease for any unleased
   * channel so the server joins it) and throws if any channel join failed.
   */
  async ensureJoined(channelIds: string | readonly string[]): Promise<void> {
    const list =
      typeof channelIds === "string"
        ? [channelIds]
        : Array.from(new Set(channelIds));
    if (list.length === 0) return;

    if (!this.wire.isConnected()) {
      throw new ChatHouseError({
        code: "NOT_CONNECTED",
        message: "Cannot join channel while WebSocket is not connected.",
        retryable: true,
      });
    }

    const missing = list.filter((id) => !this.serverJoined.has(id));
    if (missing.length === 0) return;

    for (const id of missing) {
      this.lastJoinErrors.delete(id);
      const hasLease = (this.leasesByChannel.get(id)?.size ?? 0) > 0;
      if (!hasLease) {
        this.acquireEphemeralRpcLease(id);
      } else {
        // Refresh TTL if the only lease is an ephemeral RPC lease.
        if (this.ephemeralRpcLeases.has(id)) {
          this.acquireEphemeralRpcLease(id);
        }
        this.dirtyChannels.add(id);
      }
    }

    await this.flushNow();

    for (const id of missing) {
      if (!this.serverJoined.has(id)) {
        const err = this.lastJoinErrors.get(id);
        if (err) throw err;
        throw new ChatHouseError({
          code: "AUTH_FORBIDDEN",
          message: `Failed to join channel ${id} before dispatching request.`,
          retryable: false,
        });
      }
    }
  }

  /**
   * Records that the server implicitly auto-joined this socket to `channelId`
   * (e.g. `CreateSelf`, `CreateDm`, `CreateGroup` automatically subscribe the creator).
   */
  recordServerJoined(
    channelId: string,
    exclusions: Required<ChannelEventExclusions> = {
      ...ACTIVE_EVENT_EXCLUSIONS,
    },
  ): void {
    this.serverJoined.set(channelId, { ...exclusions });
    this.lastJoinErrors.delete(channelId);
  }

  /** Returns true if `channelId` currently has at least one `"active"` (foreground) lease. */
  isActiveChannel(channelId: string): boolean {
    const ids = this.leasesByChannel.get(channelId);
    if (!ids) return false;
    for (const id of ids) {
      if (this.leasesById.get(id)?.mode === "active") return true;
    }
    return false;
  }

  /** Returns the set of channel IDs currently joined on the live socket. */
  getJoinedChannelIds(): ReadonlySet<string> {
    return new Set(this.serverJoined.keys());
  }

  /** Removes all local server-joined state for a deleted or left channel. */
  forgetChannel(channelId: string): void {
    const eph = this.ephemeralRpcLeases.get(channelId);
    if (eph) {
      clearTimeout(eph.timer);
      this.ephemeralRpcLeases.delete(channelId);
      eph.release();
    }
    this.serverJoined.delete(channelId);
    this.lastJoinErrors.delete(channelId);
    this.dirtyChannels.delete(channelId);
  }

  /** Called when the WebSocket disconnects (server drops all channel subscriptions). */
  onDisconnected(): void {
    this.serverJoined.clear();
    this.lastJoinErrors.clear();
  }

  /** Called when the WebSocket connects/reconnects: replays all active leases in batches of 100. */
  async onConnected(): Promise<void> {
    this.serverJoined.clear();
    this.lastJoinErrors.clear();
    for (const channelId of this.leasesByChannel.keys()) {
      this.dirtyChannels.add(channelId);
    }
    await this.flushNow();
  }

  /** Toggles background-tab battery saving: downgrades `"active"` / `"inbox"` leases to `"background"`. */
  setTabDowngraded(downgraded: boolean): void {
    if (this.tabDowngraded === downgraded) return;
    this.tabDowngraded = downgraded;
    for (const [channelId, leaseIds] of this.leasesByChannel.entries()) {
      for (const id of leaseIds) {
        const mode = this.leasesById.get(id)?.mode;
        if (mode === "active" || mode === "inbox") {
          this.markDirty(channelId);
          break;
        }
      }
    }
  }

  snapshot(): Array<{
    channelId: string;
    exclusions: Required<ChannelEventExclusions>;
  }> {
    return Array.from(this.serverJoined.entries()).map(
      ([channelId, exclusions]) => ({
        channelId,
        exclusions: { ...exclusions },
      }),
    );
  }

  destroy(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    for (const timer of this.pendingReleaseTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingReleaseTimers.clear();
    for (const eph of this.ephemeralRpcLeases.values()) {
      clearTimeout(eph.timer);
    }
    this.ephemeralRpcLeases.clear();
    this.leasesById.clear();
    this.leasesByChannel.clear();
    this.serverJoined.clear();
    this.lastJoinErrors.clear();
    this.dirtyChannels.clear();
  }

  private acquireEphemeralRpcLease(channelId: string): void {
    const existing = this.ephemeralRpcLeases.get(channelId);
    if (existing) {
      clearTimeout(existing.timer);
      existing.timer = setTimeout(() => {
        this.ephemeralRpcLeases.delete(channelId);
        existing.release();
      }, EPHEMERAL_RPC_LEASE_TTL_MS);
      return;
    }
    const release = this.acquire(channelId, "background");
    const timer = setTimeout(() => {
      this.ephemeralRpcLeases.delete(channelId);
      release();
    }, EPHEMERAL_RPC_LEASE_TTL_MS);
    this.ephemeralRpcLeases.set(channelId, { release, timer });
  }

  private finalizeRelease(leaseId: number): void {
    const rec = this.leasesById.get(leaseId);
    if (!rec) return;
    this.leasesById.delete(leaseId);
    const set = this.leasesByChannel.get(rec.channelId);
    if (set) {
      set.delete(leaseId);
      if (set.size === 0) {
        this.leasesByChannel.delete(rec.channelId);
      }
    }
    this.markDirty(rec.channelId);
  }

  private computeDesiredExclusions(
    channelId: string,
  ): Required<ChannelEventExclusions> | null {
    const ids = this.leasesByChannel.get(channelId);
    if (!ids || ids.size === 0) return null;

    // Bitwise AND across all active leases: an event category is excluded ONLY if every
    // lease on this channel excludes it.
    const combined: Required<ChannelEventExclusions> = {
      typing: true,
      presence: true,
      readReceipts: true,
      deliveryReceipts: true,
      reactions: true,
      channelActivity: true,
    };

    for (const id of ids) {
      const lease = this.leasesById.get(id);
      if (!lease) continue;
      const eff =
        this.tabDowngraded &&
        (lease.mode === "active" || lease.mode === "inbox")
          ? BACKGROUND_EVENT_EXCLUSIONS
          : lease.exclusions;
      combined.typing = combined.typing && eff.typing;
      combined.presence = combined.presence && eff.presence;
      combined.readReceipts = combined.readReceipts && eff.readReceipts;
      combined.deliveryReceipts =
        combined.deliveryReceipts && eff.deliveryReceipts;
      combined.reactions = combined.reactions && eff.reactions;
      combined.channelActivity =
        combined.channelActivity && eff.channelActivity;
    }
    return combined;
  }

  private markDirty(channelId: string): void {
    this.dirtyChannels.add(channelId);
    if (!this.wire.isConnected()) return;
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushNow();
    }, BATCH_FLUSH_DELAY_MS);
  }

  async flushNow(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.flushInFlight) {
      this.flushRequestedAgain = true;
      await this.flushInFlight;
      if (this.dirtyChannels.size === 0) return;
    }

    const runner = this.drainDirty().finally(() => {
      this.flushInFlight = null;
    });
    this.flushInFlight = runner;
    await runner;
  }

  private async drainDirty(): Promise<void> {
    do {
      this.flushRequestedAgain = false;
      if (!this.wire.isConnected() || this.dirtyChannels.size === 0) return;

      const candidates = Array.from(this.dirtyChannels);
      this.dirtyChannels.clear();

      const toLeave: string[] = [];
      const joinGroups = new Map<
        string,
        { exclusions: Required<ChannelEventExclusions>; channelIds: string[] }
      >();

      for (const channelId of candidates) {
        const desired = this.computeDesiredExclusions(channelId);
        const current = this.serverJoined.get(channelId);

        if (desired === null) {
          if (current !== undefined) {
            toLeave.push(channelId);
          }
          continue;
        }

        if (current !== undefined && exclusionsEqual(current, desired)) {
          continue;
        }

        const key = exclusionsKey(desired);
        let group = joinGroups.get(key);
        if (!group) {
          group = { exclusions: desired, channelIds: [] };
          joinGroups.set(key, group);
        }
        group.channelIds.push(channelId);
      }

      // Emit joins grouped by identical exclusion mask, chunked to <= 100 channels/frame.
      for (const { exclusions, channelIds } of joinGroups.values()) {
        for (let i = 0; i < channelIds.length; i += MAX_JOIN_BATCH_SIZE) {
          const chunk = channelIds.slice(i, i + MAX_JOIN_BATCH_SIZE);
          if (!this.wire.isConnected()) return;
          if (chunk.length === 1) {
            const single = chunk[0]!;
            try {
              await this.wire.joinChannel(single, exclusions);
              this.serverJoined.set(single, exclusions);
              this.lastJoinErrors.delete(single);
            } catch (err) {
              this.serverJoined.delete(single);
              this.lastJoinErrors.set(
                single,
                err instanceof ChatHouseError
                  ? err
                  : new ChatHouseError({
                      code: "AUTH_FORBIDDEN",
                      message: `Failed to join channel ${single}`,
                      cause: err,
                    }),
              );
            }
          } else {
            try {
              const results = await this.wire.joinChannels(chunk, exclusions);
              const resultById = new Map(results.map((r) => [r.channelId, r]));
              for (const id of chunk) {
                const entry = resultById.get(id);
                if (entry && entry.errorCode !== undefined) {
                  this.serverJoined.delete(id);
                  this.lastJoinErrors.set(
                    id,
                    classifyProtocolError(
                      entry.errorCode,
                      `Failed to subscribe to channel ${id} (code ${entry.errorCode})`,
                    ),
                  );
                } else {
                  this.serverJoined.set(id, exclusions);
                  this.lastJoinErrors.delete(id);
                }
              }
            } catch (err) {
              const wrapped =
                err instanceof ChatHouseError
                  ? err
                  : new ChatHouseError({
                      code: "NETWORK_ERROR",
                      message: "Failed to subscribe to channels",
                      cause: err,
                    });
              for (const id of chunk) {
                this.serverJoined.delete(id);
                this.lastJoinErrors.set(id, wrapped);
              }
            }
          }
        }
      }

      for (const channelId of toLeave) {
        if (!this.wire.isConnected()) return;
        try {
          await this.wire.leaveChannel(channelId);
          this.serverJoined.delete(channelId);
        } catch {
          this.serverJoined.delete(channelId);
        }
      }
    } while (this.flushRequestedAgain || this.dirtyChannels.size > 0);
  }
}
