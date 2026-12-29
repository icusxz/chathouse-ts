import {
  ChatHouseError,
  normalizeContentType,
  type AttachmentInput,
  type AttachmentKind,
  type ChatChannelMetadata,
  type ChatMessageMetadata,
  type ChatUserMetadata,
  type CompletedUploadBatch,
  type Logger,
  type MessageAttachment,
  type PlatformAdapter,
  type ResolvedSignedUrl,
  type UploadProgress,
} from "@chathouse/shared";
import {
  BlobCache,
  classifyProtocolError,
  compareSnowflakeAsc,
  createDefaultPlatformAdapter,
  createLogger,
  executeDirectUploadBatch,
  generateId,
  HttpClient,
  isValidSnowflake,
  maxSnowflake,
  sanitizeStringMetadata,
  SessionManager,
  snowflakeToTimestampMs,
  TopicStore,
  type UploadNegotiateResponse,
} from "@chathouse/shared/internal";
import {
  fromOptionalBigIntId,
  fromProtoConversation,
  fromProtoMember,
  fromProtoMessage,
  isPresenceJoined,
  toBigIntId,
  toProtoExclusions,
  type ServerFrame,
} from "./codec";
import { BackgroundQueryScheduler } from "./scheduler";
import {
  buildPreviewFromMessage,
  CHAT_STORE_SYMBOL,
  CHAT_TOPICS,
  computeConversationDisplayTitle,
  createEmptyTimeline,
  createInitialChatState,
  mergeConversation,
  mergeSortedMessageIds,
  selectEnrichedMessage,
  sortConversationIdsByActivity,
  type ChatStoreState,
  type ChatTopicStore,
  type RawMessageRecord,
} from "./store";
import { SubscriptionCoordinator } from "./subscriptions";
import { ChannelSyncTracker } from "./sync";
import { ChatTransport } from "./transport";
import type {
  ChannelMember,
  ChatClientBehaviorOptions,
  ChatClientConfig,
  ChatClientInspectSnapshot,
  ChatClientOptions,
  ChatDomainEventMap,
  ChatMessage,
  ChatStatus,
  ChatUser,
  Conversation,
  ForwardMessageResult,
  PushPlatform,
  SendMessageInput,
  SubscriptionMode,
  UserSummary,
} from "./types";

const TYPING_THROTTLE_MS = 2_000;
const DEFAULT_TAB_DOWNGRADE_DELAY_MS = 15_000;
const DEFAULT_LIVE_INBOX_CHANNELS = 25;
const DEFAULT_MAX_BACKGROUND_CHANNELS = 150;
const DEFAULT_MAX_AUTO_HYDRATE_PAGES = 5;
const DEFAULT_BG_QUERY_SPACING_MS = 250;
const REPLY_PARENT_BATCH_WINDOW_MS = 10;
const RECENT_MESSAGE_RETRY_AGE_MS = 2_000;
const RECENT_MESSAGE_RETRY_DELAY_MS = 250;
const UPLOAD_BATCH_EXPIRY_MARGIN_MS = 30_000;
const FOREVER_ISO = "9999-12-31T23:59:59.000Z";

type EventListenerMap = {
  [K in keyof ChatDomainEventMap]: Set<
    (payload: ChatDomainEventMap[K]) => void
  >;
};

interface FailedSendRecord {
  input: SendMessageInput;
  uploadedBatch?: CompletedUploadBatch;
}

interface AutoLeaseEntry {
  tier: "inbox" | "background";
  release: () => void;
}

function wrapError(err: unknown, fallbackMessage: string): ChatHouseError {
  return err instanceof ChatHouseError
    ? err
    : new ChatHouseError({
        code: "INTERNAL_ERROR",
        message: err instanceof Error ? err.message : fallbackMessage,
        cause: err,
      });
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Parses human-friendly mute shorthands (`"15m"`, `"1h"`, `"8h"`, `"24h"`, `"7d"`, `"forever"`). */
export function resolveMuteUntilIso(
  until: Date | number | string | "forever",
  nowMs: number,
): string {
  if (until === "forever") return FOREVER_ISO;
  if (until instanceof Date) return until.toISOString();
  if (typeof until === "number") return new Date(until).toISOString();

  const trimmed = until.trim();
  const shorthand = /^(\d+)\s*([mhdw])$/i.exec(trimmed);
  if (shorthand) {
    const amount = Number(shorthand[1]);
    const unit = shorthand[2]!.toLowerCase();
    const mult =
      unit === "m"
        ? 60_000
        : unit === "h"
          ? 3_600_000
          : unit === "d"
            ? 86_400_000
            : 604_800_000;
    return new Date(nowMs + amount * mult).toISOString();
  }

  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new ChatHouseError({
      code: "VALIDATION_ERROR",
      message: `Invalid mute duration or timestamp: '${until}'`,
    });
  }
  return new Date(parsed).toISOString();
}

/**
 * Framework-agnostic client for ChatHouse Cloud Chat.
 *
 * Handles session lifecycle, realtime messaging, channel subscriptions,
 * reactions, typing indicators, presence, read/delivery receipts, attachments,
 * and push device registration.
 */
export class ChatClient {
  private readonly store: ChatTopicStore;
  private readonly session: SessionManager;
  private readonly http: HttpClient;
  private readonly blobs: BlobCache;
  private readonly transport: ChatTransport;

  private readonly platform: PlatformAdapter;
  private readonly logger: Logger;
  private readonly behavior: Required<ChatClientBehaviorOptions>;
  private readonly subscriptions: SubscriptionCoordinator;
  private readonly syncTracker = new ChannelSyncTracker();
  private readonly scheduler: BackgroundQueryScheduler;

  private readonly listeners: EventListenerMap = {
    "status:change": new Set(),
    "message:received": new Set(),
    "message:updated": new Set(),
    "message:deleted": new Set(),
    "channel:created": new Set(),
    "channel:deleted": new Set(),
    "channel:updated": new Set(),
    "member:left": new Set(),
    "reaction:updated": new Set(),
    "typing:change": new Set(),
    "presence:change": new Set(),
    "receipt:read": new Set(),
    "receipt:delivered": new Set(),
    error: new Set(),
  };

  private readonly autoLeases = new Map<string, AutoLeaseEntry>();
  private readonly typingExpiryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly lastTypingSentAt = new Map<string, number>();
  private readonly failedOptimisticInputs = new Map<string, FailedSendRecord>();
  private readonly earlyConfirmedByClientId = new Map<string, string>();
  private readonly pendingReplyParents = new Map<string, Set<string>>();
  private readonly replyParentTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly requestedReplyParents = new Set<string>();
  private readonly channelsScrolledUp = new Set<string>();
  private readonly dispatchedReadByChannel = new Map<string, string>();
  private loadedInboxPages = 0;

  private tabDowngradeTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubVisibility: (() => void) | null = null;
  private destroyed = false;

  constructor(options: ChatClientOptions) {
    this.platform = createDefaultPlatformAdapter(options.platform);
    this.logger = createLogger("chathouse:chat", options.logger);
    this.behavior = {
      autoConnect: options.options?.autoConnect ?? true,
      maxAutoHydratePages: Math.max(
        1,
        options.options?.maxAutoHydratePages ?? DEFAULT_MAX_AUTO_HYDRATE_PAGES,
      ),
      hydrateAllConversations:
        options.options?.hydrateAllConversations ?? false,
      autoJoinConversationsInBackground:
        options.options?.autoJoinConversationsInBackground ?? true,
      liveInboxChannels: Math.max(
        0,
        options.options?.liveInboxChannels ?? DEFAULT_LIVE_INBOX_CHANNELS,
      ),
      maxBackgroundChannels: Math.max(
        0,
        options.options?.maxBackgroundChannels ??
          DEFAULT_MAX_BACKGROUND_CHANNELS,
      ),
      backgroundQuerySpacingMs:
        options.options?.backgroundQuerySpacingMs ??
        DEFAULT_BG_QUERY_SPACING_MS,
      tabHiddenDowngradeDelayMs:
        options.options?.tabHiddenDowngradeDelayMs ??
        DEFAULT_TAB_DOWNGRADE_DELAY_MS,
      autoMarkDelivered: options.options?.autoMarkDelivered ?? true,
      rpcTimeoutMs: options.options?.rpcTimeoutMs ?? 15_000,
      subscriptionReleaseGraceMs:
        options.options?.subscriptionReleaseGraceMs ?? 50,
    };

    this.scheduler = new BackgroundQueryScheduler({
      spacingMs: this.behavior.backgroundQuerySpacingMs,
    });
    this.store = new TopicStore<ChatStoreState>(
      createInitialChatState(options.userId),
    );
    Object.defineProperty(this, CHAT_STORE_SYMBOL, {
      value: this.store,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    this.session = new SessionManager({
      service: "chat",
      baseUrl: options.baseUrl,
      config: options.session,
      platform: this.platform,
      logger: this.logger,
    });
    this.http = new HttpClient({
      baseUrl: options.baseUrl,
      session: this.session,
      platform: this.platform,
    });
    this.blobs = new BlobCache({
      http: this.http,
      platform: this.platform,
    });

    this.transport = new ChatTransport({
      baseUrl: options.baseUrl,
      wsUrl: options.wsUrl,
      http: this.http,
      platform: this.platform,
      logger: this.logger,
      rpcTimeoutMs: this.behavior.rpcTimeoutMs,
      handlers: {
        onStatusChange: (status, previousStatus, error) => {
          this.store.update([CHAT_TOPICS.connection], (s) => ({
            ...s,
            connection: {
              status,
              latencyMs: this.transport.getLatencyMs(),
              error,
            },
          }));
          this.emit("status:change", {
            status,
            previousStatus,
            latencyMs: this.transport.getLatencyMs(),
          });
          if (error) {
            this.emit("error", { error });
          }
        },
        onConnected: (isReconnect) => {
          void this.handleSocketConnected(isReconnect);
        },
        onDisconnected: () => {
          this.subscriptions.onDisconnected();
          this.scheduler.clear("WebSocket disconnected");
        },
        onServerEvent: (frame) => {
          this.handleServerEvent(frame);
        },
        onHeartbeatPong: (latencyMs, serverTimestampMs) => {
          this.syncTracker.recordHeartbeatPong(
            serverTimestampMs,
            this.subscriptions.getJoinedChannelIds(),
          );
          this.store.update([CHAT_TOPICS.connection], (s) => ({
            ...s,
            connection: {
              ...s.connection,
              latencyMs,
            },
          }));
        },
      },
    });

    this.subscriptions = new SubscriptionCoordinator(
      {
        isConnected: () => this.transport.isConnected(),
        joinChannel: async (channelId, exclusions) => {
          await this.transport.request(
            {
              case: "joinChannel",
              value: {
                channelId: toBigIntId(channelId),
                excludeEvents: toProtoExclusions(exclusions),
              },
            },
            "joinChannelAck",
          );
        },
        joinChannels: async (channelIds, exclusions) => {
          const ack = await this.transport.request(
            {
              case: "joinChannels",
              value: {
                channelIds: channelIds.map(toBigIntId),
                excludeEvents: toProtoExclusions(exclusions),
              },
            },
            "joinChannelsAck",
          );
          return ack.results.map((r) => ({
            channelId: r.channelId.toString(),
            errorCode: r.errorCode,
          }));
        },
        leaveChannel: async (channelId) => {
          await this.transport.request(
            {
              case: "leaveChannel",
              value: { channelId: toBigIntId(channelId) },
            },
            "leaveChannelAck",
          );
        },
      },
      this.behavior.subscriptionReleaseGraceMs,
    );

    if (this.behavior.tabHiddenDowngradeDelayMs > 0) {
      this.unsubVisibility = this.platform.onVisibilityChange((state) => {
        if (state === "hidden") {
          this.clearTabDowngradeTimer();
          this.tabDowngradeTimer = setTimeout(() => {
            this.tabDowngradeTimer = null;
            this.subscriptions.setTabDowngraded(true);
          }, this.behavior.tabHiddenDowngradeDelayMs);
        } else {
          this.clearTabDowngradeTimer();
          this.subscriptions.setTabDowngraded(false);
          this.transport.sendHeartbeatPingNow();
        }
      });
    }

    if (this.behavior.autoConnect) {
      void this.connect().catch(() => {
        // Error surfaced via status:change / error event and store state.
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle & Events
  // ---------------------------------------------------------------------------

  async connect(): Promise<void> {
    await this.transport.connect();
  }

  disconnect(): void {
    this.transport.disconnect();
  }

  async reconnect(): Promise<void> {
    this.transport.disconnect();
    await this.transport.connect();
  }

  /**
   * Disconnects, clears the saved session, and resets all local state for the current user.
   */
  async logout(): Promise<void> {
    this.clearTabDowngradeTimer();
    this.transport.disconnect(1000, "User logout");
    this.scheduler.clear("User logout");
    for (const timer of this.typingExpiryTimers.values()) {
      clearTimeout(timer);
    }
    this.typingExpiryTimers.clear();
    this.lastTypingSentAt.clear();
    this.failedOptimisticInputs.clear();
    this.earlyConfirmedByClientId.clear();
    this.clearReplyParentBatchers();
    this.channelsScrolledUp.clear();
    this.dispatchedReadByChannel.clear();
    this.loadedInboxPages = 0;
    for (const entry of this.autoLeases.values()) {
      entry.release();
    }
    this.autoLeases.clear();
    this.syncTracker.reset();
    this.blobs.clear();
    await this.session.reset();
    this.store.update("*", () => createInitialChatState());
  }

  getStatus(): ChatStatus {
    return this.transport.getStatus();
  }

  /** Subscribes to any state update on this client (useful for Vanilla JS / Vue / Svelte / Solid). */
  subscribe(listener: () => void): () => void {
    return this.store.subscribeAll(listener);
  }

  /** Returns the loaded app configuration, or `null` if not yet fetched. */
  getConfig(): ChatClientConfig | null {
    return this.store.getState().config;
  }

  /** Returns the authenticated user profile, or `null` if not yet loaded. */
  getCurrentUser(): ChatUser | null {
    return this.store.getState().currentUser;
  }

  /** Returns all hydrated conversations sorted by latest activity. */
  getConversations(): Conversation[] {
    const s = this.store.getState();
    const out: Conversation[] = [];
    for (const id of s.sortedConversationIds) {
      const conv = s.conversationsById[id];
      if (conv) out.push(conv);
    }
    return out;
  }

  /** Returns a single conversation snapshot by ID, or `null` if not loaded. */
  getConversation(channelId: string): Conversation | null {
    return this.store.getState().conversationsById[channelId] ?? null;
  }

  /** Returns enriched confirmed + optimistic messages for `channelId` in chronological order. */
  getMessages(channelId: string): ChatMessage[] {
    const s = this.store.getState();
    const tl = s.timelines[channelId];
    if (!tl) return [];
    const now = this.platform.now();
    const out: ChatMessage[] = [];
    for (const id of tl.messageIds) {
      const raw = s.messagesById[id];
      if (raw) out.push(selectEnrichedMessage(s, raw, now));
    }
    for (const cid of tl.optimisticIds) {
      const raw = s.optimisticByClientId[cid];
      if (raw) out.push(selectEnrichedMessage(s, raw, now));
    }
    return out;
  }

  /** Returns users currently typing in `channelId`. */
  getTypingUsers(channelId: string): UserSummary[] {
    const s = this.store.getState();
    const map = s.typingByChannel[channelId];
    if (!map) return [];
    return Object.keys(map).map(
      (uid) =>
        s.usersById[uid] ?? { userId: uid, displayName: null, avatarUrl: null },
    );
  }

  /** Returns channel presence summary (`onlineCount` and per-user `knownOnline` map). */
  getPresence(channelId: string): {
    onlineCount: number;
    knownOnline: Record<string, boolean>;
  } {
    const slice = this.store.getState().presenceByChannel[channelId];
    if (!slice) return { onlineCount: 0, knownOnline: {} };
    return {
      onlineCount: slice.onlineCount,
      knownOnline: { ...slice.knownOnline },
    };
  }

  /** Returns loaded members for `channelId`. */
  getChannelMembers(channelId: string): ChannelMember[] {
    return this.store.getState().membersByChannel[channelId]?.members ?? [];
  }

  on<K extends keyof ChatDomainEventMap>(
    event: K,
    listener: (payload: ChatDomainEventMap[K]) => void,
  ): () => void {
    const set = this.listeners[event];
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  inspect(): ChatClientInspectSnapshot {
    const s = this.store.getState();
    return {
      status: s.connection.status,
      latencyMs: s.connection.latencyMs,
      currentUserId: s.currentUserId,
      conversationCount: s.sortedConversationIds.length,
      hydratedChannelCount: this.syncTracker.getHydratedChannelIds().length,
      activeSubscriptions: this.subscriptions.snapshot(),
      syncCursors: this.syncTracker.snapshotCursors(),
      blobCacheEntries: this.blobs.size(),
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearTabDowngradeTimer();
    this.unsubVisibility?.();
    this.unsubVisibility = null;
    for (const timer of this.typingExpiryTimers.values()) {
      clearTimeout(timer);
    }
    this.typingExpiryTimers.clear();
    for (const entry of this.autoLeases.values()) {
      entry.release();
    }
    this.autoLeases.clear();
    this.failedOptimisticInputs.clear();
    this.earlyConfirmedByClientId.clear();
    this.clearReplyParentBatchers();
    this.channelsScrolledUp.clear();
    this.dispatchedReadByChannel.clear();
    this.scheduler.destroy();
    this.subscriptions.destroy();
    this.syncTracker.reset();
    this.transport.destroy();
    this.session.destroy();
    this.blobs.clear();
    for (const key of Object.keys(this.listeners) as Array<
      keyof EventListenerMap
    >) {
      this.listeners[key].clear();
    }
  }

  // ---------------------------------------------------------------------------
  // App Config & User Profile
  // ---------------------------------------------------------------------------

  async loadConfig(): Promise<ChatClientConfig> {
    const config = await this.http.get<ChatClientConfig>("/v1/config");
    this.transport.setHeartbeatTiming(
      config.presenceHeartbeatIntervalMillis,
      config.presenceTimeoutMillis,
    );
    this.transport.setMaxFrameSizeBytes(config.maxFrameSizeBytes);
    this.store.update([CHAT_TOPICS.config, CHAT_TOPICS.conversations], (s) => ({
      ...s,
      config,
    }));
    return config;
  }

  async loadCurrentUser(): Promise<ChatUser> {
    const user = await this.http.get<ChatUser>("/v1/users/me");
    this.store.update([CHAT_TOPICS.currentUser], (s) => ({
      ...s,
      currentUser: user,
      currentUserId: user.userId,
      usersById: {
        ...s.usersById,
        [user.userId]: {
          userId: user.userId,
          displayName: user.displayName,
          avatarUrl: user.avatarUrl,
        },
      },
    }));
    return user;
  }

  async updateProfile(input: {
    displayName?: string | null;
    avatarUrl?: string | null;
  }): Promise<ChatUser> {
    if (this.transport.isConnected()) {
      const ack = await this.transport.request(
        {
          case: "updateUserProfile",
          value: {
            ...(input.displayName !== undefined
              ? {
                  displayName:
                    input.displayName === null
                      ? {}
                      : { value: input.displayName },
                }
              : {}),
            ...(input.avatarUrl !== undefined
              ? {
                  avatarUrl:
                    input.avatarUrl === null ? {} : { value: input.avatarUrl },
                }
              : {}),
          },
        },
        "updateUserProfileAck",
      );
      const displayName = ack.displayName ?? null;
      const avatarUrl = ack.avatarUrl ?? null;
      this.applyUserProfileUpdate(ack.userId, displayName, avatarUrl);
      const curr = this.store.getState().currentUser;
      if (curr) return curr;
      // Do not fall through and double-fire REST when currentUser wasn't hydrated yet.
      const synthesized: ChatUser = {
        userId: ack.userId,
        displayName,
        avatarUrl,
        metadata: {} as ChatUserMetadata,
      };
      this.store.update([CHAT_TOPICS.currentUser], (s) => ({
        ...s,
        currentUser: s.currentUser ?? synthesized,
        currentUserId: s.currentUserId ?? ack.userId,
      }));
      return synthesized;
    }

    const restBody: { displayName?: string | null; avatarUrl?: string | null } =
      {};
    if (input.displayName !== undefined) {
      restBody.displayName = input.displayName;
    }
    if (input.avatarUrl !== undefined) {
      restBody.avatarUrl = input.avatarUrl;
    }
    const updated = await this.http.patch<ChatUser>("/v1/users/me", restBody);
    this.store.update([CHAT_TOPICS.currentUser], (s) => ({
      ...s,
      currentUser: updated,
      currentUserId: updated.userId,
      usersById: {
        ...s.usersById,
        [updated.userId]: {
          userId: updated.userId,
          displayName: updated.displayName,
          avatarUrl: updated.avatarUrl,
        },
      },
    }));
    return updated;
  }

  async updateUserMetadata(input: {
    set?: ChatUserMetadata;
    delete?: string[];
  }): Promise<ChatUserMetadata> {
    if (
      !this.transport.isConnected() &&
      (!input.delete || input.delete.length === 0)
    ) {
      const updated = await this.http.patch<ChatUser>("/v1/users/me", {
        metadata: sanitizeStringMetadata(input.set),
      });
      this.store.update([CHAT_TOPICS.currentUser], (s) => ({
        ...s,
        currentUser: updated,
        currentUserId: updated.userId,
      }));
      return updated.metadata;
    }

    const ack = await this.transport.request(
      {
        case: "updateUserMetadata",
        value: {
          setMetadata: sanitizeStringMetadata(input.set),
          deleteMetadata: input.delete ?? [],
        },
      },
      "updateUserMetadataAck",
    );
    const metadata = { ...ack.metadata } as ChatUserMetadata;
    this.store.update([CHAT_TOPICS.currentUser], (s) => ({
      ...s,
      currentUser: s.currentUser
        ? { ...s.currentUser, metadata }
        : s.currentUser,
    }));
    return metadata;
  }

  // ---------------------------------------------------------------------------
  // Subscriptions
  // ---------------------------------------------------------------------------

  subscribeChannel(
    channelId: string,
    mode: SubscriptionMode = "active",
  ): () => void {
    return this.subscriptions.acquire(channelId, mode);
  }

  subscribeChannels(
    channelIds: readonly string[],
    mode: SubscriptionMode = "background",
  ): () => void {
    return this.subscriptions.acquireMany(channelIds, mode);
  }

  /**
   * Hints whether the user's message list viewport is currently anchored at the bottom
   * of `channelId`. When `false`, incoming messages still increment the local unread badge
   * even while the channel has an active foreground subscription.
   */
  setChannelViewportAtBottom(channelId: string, atBottom: boolean): void {
    if (atBottom) {
      this.channelsScrolledUp.delete(channelId);
    } else {
      this.channelsScrolledUp.add(channelId);
    }
  }

  // ---------------------------------------------------------------------------
  // Channels & Inbox
  // ---------------------------------------------------------------------------

  async fetchConversations(options?: {
    limit?: number;
    beforeCursor?: string | null;
  }): Promise<{ conversations: Conversation[]; nextCursor: string | null }> {
    return this.fetchConversationsPage({
      limit: options?.limit,
      beforeCursor: options?.beforeCursor,
      autoDrain: true,
    });
  }

  private async fetchConversationsPage(options?: {
    limit?: number;
    beforeCursor?: string | null;
    autoDrain?: boolean;
    reconcileDmPeers?: boolean;
    preservePageCount?: boolean;
  }): Promise<{ conversations: Conversation[]; nextCursor: string | null }> {
    const limit = Math.min(100, Math.max(1, options?.limit ?? 100));
    const isFirstPage = !options?.beforeCursor;

    this.store.update([CHAT_TOPICS.conversations], (s) => ({
      ...s,
      inbox: { ...s.inbox, isLoading: true, error: null },
    }));

    try {
      const page = await this.transport.request(
        {
          case: "fetchConversations",
          value: {
            limit,
            ...(options?.beforeCursor
              ? { beforeCursor: toBigIntId(options.beforeCursor) }
              : {}),
          },
        },
        "conversationsPage",
      );

      const conversations = page.conversations.map((item) =>
        fromProtoConversation(item, "hydrated"),
      );
      const nextCursor = fromOptionalBigIntId(page.nextCursor);
      if (!options?.preservePageCount) {
        this.loadedInboxPages = isFirstPage ? 1 : this.loadedInboxPages + 1;
      }

      this.upsertConversations(conversations, {
        updateInboxCursor: true,
        nextCursor,
        isLoading: false,
      });

      this.reconcileAutoLeases();

      // Automatically drain remaining creation-ordered inbox pages in the background up to
      // `maxAutoHydratePages` so older DMs still get joined & receive live messages/unreads.
      const maxPages = this.behavior.hydrateAllConversations
        ? Number.POSITIVE_INFINITY
        : this.behavior.maxAutoHydratePages;
      const willDrain =
        isFirstPage &&
        options?.autoDrain !== false &&
        Boolean(nextCursor) &&
        maxPages > 1;

      if (willDrain && nextCursor) {
        void this.drainRemainingInboxPages(nextCursor, limit, maxPages - 1);
      } else if (options?.reconcileDmPeers !== false) {
        void this.reconcileInboxDmPeers();
      }

      return { conversations, nextCursor };
    } catch (err) {
      const wrapped = wrapError(err, "Failed to fetch conversations");
      this.store.update([CHAT_TOPICS.conversations], (s) => ({
        ...s,
        inbox: {
          ...s.inbox,
          isLoading: false,
          attempted: true,
          error: wrapped,
        },
      }));
      throw wrapped;
    }
  }

  async fetchAllConversations(pageSize = 100): Promise<Conversation[]> {
    this.store.update([CHAT_TOPICS.conversations], (s) => ({
      ...s,
      inbox: { ...s.inbox, isHydratingAll: true, error: null },
    }));

    const collected: Conversation[] = [];
    let cursor: string | null = null;
    try {
      while (true) {
        const page: {
          conversations: Conversation[];
          nextCursor: string | null;
        } =
          cursor === null
            ? await this.fetchConversationsPage({
                limit: pageSize,
                autoDrain: false,
                reconcileDmPeers: false,
              })
            : await this.scheduler.schedule(
                () =>
                  this.fetchConversationsPage({
                    limit: pageSize,
                    beforeCursor: cursor,
                    autoDrain: false,
                    reconcileDmPeers: false,
                  }),
                `conversations:${cursor}`,
              );

        collected.push(...page.conversations);
        if (!page.nextCursor) break;
        // Strict downward keyset cursor guard (channel_id DESC) prevents infinite loops.
        if (
          cursor !== null &&
          compareSnowflakeAsc(page.nextCursor, cursor) >= 0
        ) {
          break;
        }
        cursor = page.nextCursor;
      }
      void this.reconcileInboxDmPeers();
      return collected;
    } finally {
      this.store.update([CHAT_TOPICS.conversations], (s) => ({
        ...s,
        inbox: { ...s.inbox, isHydratingAll: false },
      }));
    }
  }

  async fetchChannel(channelId: string): Promise<Conversation | null> {
    const resp = await this.transport.request(
      {
        case: "fetchChannel",
        value: { channelId: toBigIntId(channelId) },
      },
      "fetchChannelResponse",
    );
    if (!resp.channel) return null;
    const conv = fromProtoConversation(resp.channel, "hydrated");
    this.upsertConversations([conv]);
    this.reconcileAutoLeases();
    return conv;
  }

  async createSelf(
    metadata?: ChatChannelMetadata,
  ): Promise<{ channelId: string; isNew: boolean }> {
    const ack = await this.transport.request(
      {
        case: "createSelf",
        value: {
          clientReqId: generateId(),
          metadata: sanitizeStringMetadata(metadata),
        },
      },
      "createSelfAck",
    );
    const channelId = ack.channelId.toString();
    // Newly created channels are automatically subscribed for the creator.
    this.subscriptions.recordServerJoined(channelId);
    await this.fetchChannel(channelId).catch(() => null);
    return { channelId, isNew: ack.isNew };
  }

  async createDm(
    recipientUserId: string,
    metadata?: ChatChannelMetadata,
  ): Promise<{ channelId: string; recipientUserId: string; isNew: boolean }> {
    const ack = await this.transport.request(
      {
        case: "createDm",
        value: {
          clientReqId: generateId(),
          recipientUserId,
          metadata: sanitizeStringMetadata(metadata),
        },
      },
      "createDmAck",
    );
    const channelId = ack.channelId.toString();
    this.subscriptions.recordServerJoined(channelId);
    await this.fetchChannel(channelId).catch(() => null);
    return {
      channelId,
      recipientUserId: ack.recipientUserId,
      isNew: ack.isNew,
    };
  }

  async createGroup(input: {
    name: string;
    participantUserIds: string[];
    metadata?: ChatChannelMetadata;
  }): Promise<{
    channelId: string;
    name: string;
    isPublic: boolean;
    participantCount: number;
  }> {
    const ack = await this.transport.request(
      {
        case: "createGroup",
        value: {
          clientReqId: generateId(),
          name: input.name,
          participantUserIds: input.participantUserIds,
          isPublic: false,
          metadata: sanitizeStringMetadata(input.metadata),
        },
      },
      "createGroupAck",
    );
    const channelId = ack.channelId.toString();
    this.subscriptions.recordServerJoined(channelId);
    await this.fetchChannel(channelId).catch(() => null);
    return {
      channelId,
      name: ack.name,
      isPublic: ack.isPublic,
      participantCount: ack.participantCount,
    };
  }

  async updateChannelMetadata(
    channelId: string,
    patch: { set?: ChatChannelMetadata; delete?: string[] },
  ): Promise<ChatChannelMetadata> {
    await this.subscriptions.ensureJoined(channelId);
    const ack = await this.transport.request(
      {
        case: "updateChannelMetadata",
        value: {
          channelId: toBigIntId(channelId),
          setMetadata: sanitizeStringMetadata(patch.set),
          deleteMetadata: patch.delete ?? [],
        },
      },
      "updateChannelMetadataAck",
    );
    const metadata = { ...ack.metadata } as ChatChannelMetadata;
    this.store.update(
      [CHAT_TOPICS.conversations, CHAT_TOPICS.channel(channelId)],
      (s) => {
        const prev = s.conversationsById[channelId];
        if (!prev) return s;
        return {
          ...s,
          conversationsById: {
            ...s.conversationsById,
            [channelId]: { ...prev, metadata },
          },
        };
      },
    );
    return metadata;
  }

  async leaveGroup(channelId: string): Promise<void> {
    await this.transport.request(
      {
        case: "leaveGroup",
        value: { channelId: toBigIntId(channelId) },
      },
      "leaveGroupAck",
    );
    this.removeChannelLocally(channelId);
  }

  async deleteChannel(channelId: string): Promise<void> {
    await this.transport.request(
      {
        case: "deleteChannel",
        value: { channelId: toBigIntId(channelId) },
      },
      "deleteChannelAck",
    );
    this.removeChannelLocally(channelId);
  }

  async fetchChannelMembers(
    channelId: string,
    options?: { limit?: number; afterCursor?: string | null },
  ): Promise<{
    members: ChannelMember[];
    totalMembers: number;
    nextCursor: string | null;
  }> {
    this.store.update([CHAT_TOPICS.members(channelId)], (s) => {
      const prev = s.membersByChannel[channelId] ?? {
        members: [],
        totalMembers: 0,
        nextCursor: null,
        isLoading: false,
        initialized: false,
        attempted: false,
        error: null,
      };
      return {
        ...s,
        membersByChannel: {
          ...s.membersByChannel,
          [channelId]: { ...prev, isLoading: true, error: null },
        },
      };
    });

    try {
      await this.subscriptions.ensureJoined(channelId);
      const page = await this.transport.request(
        {
          case: "fetchChannelMembers",
          value: {
            channelId: toBigIntId(channelId),
            limit: options?.limit ?? 50,
            ...(options?.afterCursor
              ? { afterCursor: options.afterCursor }
              : {}),
          },
        },
        "channelMembersPage",
      );

      const members = page.members.map(fromProtoMember);
      const nextCursor = page.nextCursor ?? null;
      const isFirstPage = !options?.afterCursor;

      this.store.update(
        [CHAT_TOPICS.members(channelId), CHAT_TOPICS.watermarks(channelId)],
        (s) => {
          const prev = s.membersByChannel[channelId];
          const mergedMembers = isFirstPage
            ? members
            : [
                ...(prev?.members ?? []),
                ...members.filter(
                  (m) =>
                    !(prev?.members ?? []).some((e) => e.userId === m.userId),
                ),
              ];
          const usersById = { ...s.usersById };
          const prevWatermarks = s.watermarksByChannel[channelId] ?? {
            myReadMessageId: null,
            myReceivedMessageId: null,
            peerReadByUser: {},
            peerReceivedByUser: {},
          };
          const peerReadByUser = { ...prevWatermarks.peerReadByUser };
          const peerReceivedByUser = { ...prevWatermarks.peerReceivedByUser };

          for (const m of members) {
            usersById[m.userId] = {
              userId: m.userId,
              displayName: m.displayName,
              avatarUrl: m.avatarUrl,
            };
            if (m.lastReadMessageId) {
              peerReadByUser[m.userId] =
                maxSnowflake(peerReadByUser[m.userId], m.lastReadMessageId) ??
                m.lastReadMessageId;
            }
            if (m.lastReceivedMessageId) {
              peerReceivedByUser[m.userId] =
                maxSnowflake(
                  peerReceivedByUser[m.userId],
                  m.lastReceivedMessageId,
                ) ?? m.lastReceivedMessageId;
            }
          }

          return {
            ...s,
            usersById,
            membersByChannel: {
              ...s.membersByChannel,
              [channelId]: {
                members: mergedMembers,
                totalMembers:
                  page.totalMembers > 0
                    ? page.totalMembers
                    : (prev?.totalMembers ?? mergedMembers.length),
                nextCursor,
                isLoading: false,
                initialized: true,
                attempted: true,
                error: null,
              },
            },
            watermarksByChannel: {
              ...s.watermarksByChannel,
              [channelId]: {
                ...prevWatermarks,
                peerReadByUser,
                peerReceivedByUser,
              },
            },
          };
        },
      );

      return {
        members,
        totalMembers: page.totalMembers,
        nextCursor,
      };
    } catch (err) {
      const wrapped = wrapError(err, "Failed to fetch channel members");
      this.store.update([CHAT_TOPICS.members(channelId)], (s) => {
        const prev = s.membersByChannel[channelId] ?? {
          members: [],
          totalMembers: 0,
          nextCursor: null,
          isLoading: false,
          initialized: false,
          attempted: false,
          error: null,
        };
        return {
          ...s,
          membersByChannel: {
            ...s.membersByChannel,
            [channelId]: {
              ...prev,
              isLoading: false,
              attempted: true,
              error: wrapped,
            },
          },
        };
      });
      throw wrapped;
    }
  }

  async fetchDmPeers(
    channelIds: readonly string[],
  ): Promise<Record<string, ChannelMember>> {
    if (channelIds.length === 0) return {};
    const result: Record<string, ChannelMember> = {};
    for (let i = 0; i < channelIds.length; i += 100) {
      const chunk = channelIds.slice(i, i + 100);
      const resp = await this.transport.request(
        {
          case: "fetchDmPeers",
          value: { channelIds: chunk.map(toBigIntId) },
        },
        "fetchDmPeersResponse",
      );
      for (const entry of resp.peers) {
        if (entry.peer) {
          result[entry.channelId.toString()] = fromProtoMember(entry.peer);
        }
      }
    }

    if (Object.keys(result).length > 0) {
      const cids = Object.keys(result);
      const topics = [
        CHAT_TOPICS.conversations,
        ...cids.flatMap((cid) => [
          CHAT_TOPICS.channel(cid),
          CHAT_TOPICS.presence(cid),
          CHAT_TOPICS.watermarks(cid),
        ]),
      ];
      this.store.update(topics, (s) => {
        const conversationsById = { ...s.conversationsById };
        const usersById = { ...s.usersById };
        const presenceByChannel = { ...s.presenceByChannel };
        const watermarksByChannel = { ...s.watermarksByChannel };
        for (const [cid, peer] of Object.entries(result)) {
          usersById[peer.userId] = {
            userId: peer.userId,
            displayName: peer.displayName,
            avatarUrl: peer.avatarUrl,
          };
          const conv = conversationsById[cid];
          if (conv) {
            const next = { ...conv, otherUser: peer };
            next.displayTitle = computeConversationDisplayTitle(next);
            conversationsById[cid] = next;
          }

          const prevPresence = presenceByChannel[cid] ?? {
            onlineCount: 0,
            knownOnline: {},
          };
          presenceByChannel[cid] = {
            onlineCount:
              prevPresence.onlineCount > 0
                ? prevPresence.onlineCount
                : peer.isOnline
                  ? 1
                  : 0,
            knownOnline: {
              ...prevPresence.knownOnline,
              [peer.userId]: peer.isOnline,
            },
          };

          if (peer.lastReadMessageId || peer.lastReceivedMessageId) {
            const prevWm = watermarksByChannel[cid] ?? {
              myReadMessageId: null,
              myReceivedMessageId: null,
              peerReadByUser: {},
              peerReceivedByUser: {},
            };
            const peerReadByUser = { ...prevWm.peerReadByUser };
            const peerReceivedByUser = { ...prevWm.peerReceivedByUser };
            if (peer.lastReadMessageId) {
              peerReadByUser[peer.userId] =
                maxSnowflake(
                  peerReadByUser[peer.userId],
                  peer.lastReadMessageId,
                ) ?? peer.lastReadMessageId;
            }
            if (peer.lastReceivedMessageId) {
              peerReceivedByUser[peer.userId] =
                maxSnowflake(
                  peerReceivedByUser[peer.userId],
                  peer.lastReceivedMessageId,
                ) ?? peer.lastReceivedMessageId;
            }
            watermarksByChannel[cid] = {
              ...prevWm,
              peerReadByUser,
              peerReceivedByUser,
            };
          }
        }
        return {
          ...s,
          conversationsById,
          usersById,
          presenceByChannel,
          watermarksByChannel,
        };
      });
    }

    return result;
  }

  // ---------------------------------------------------------------------------
  // Messages & Delta Sync
  // ---------------------------------------------------------------------------

  async fetchMessages(
    channelId: string,
    options?: { limit?: number; beforeCursor?: string; afterCursor?: string },
  ): Promise<{ messages: ChatMessage[]; nextCursor: string | null }> {
    const isOlder = Boolean(options?.beforeCursor);
    const isNewer = Boolean(options?.afterCursor);

    this.store.update([CHAT_TOPICS.messages(channelId)], (s) => {
      const prev = s.timelines[channelId] ?? createEmptyTimeline();
      return {
        ...s,
        timelines: {
          ...s.timelines,
          [channelId]: {
            ...prev,
            isLoading: !isOlder && !isNewer ? true : prev.isLoading,
            isLoadingOlder: isOlder ? true : prev.isLoadingOlder,
            isLoadingNewer: isNewer ? true : prev.isLoadingNewer,
            error: null,
          },
        },
      };
    });

    try {
      await this.subscriptions.ensureJoined(channelId);
      const page = await this.transport.request(
        {
          case: "fetchMessages",
          value: {
            channelId: toBigIntId(channelId),
            limit: options?.limit ?? 50,
            ...(options?.beforeCursor
              ? { beforeCursor: toBigIntId(options.beforeCursor) }
              : {}),
            ...(options?.afterCursor
              ? { afterCursor: toBigIntId(options.afterCursor) }
              : {}),
          },
        },
        "messagesPage",
      );

      const rawMessages = page.messages.map(fromProtoMessage);
      const referenced = page.referencedMessages.map(fromProtoMessage);
      const nextCursor = fromOptionalBigIntId(page.nextCursor);

      this.store.update([CHAT_TOPICS.messages(channelId)], (s) => {
        const messagesById = { ...s.messagesById };
        // Always refresh referenced_messages so reply previews reflect edits/deletes.
        for (const ref of referenced) {
          messagesById[ref.id] = ref;
        }
        for (const msg of rawMessages) {
          messagesById[msg.id] = msg;
        }

        const reactionsByMessage = { ...s.reactionsByMessage };
        for (const msg of rawMessages) {
          if (msg.deletedAt !== null) {
            delete reactionsByMessage[msg.id];
          } else {
            reactionsByMessage[msg.id] = reactionsByMessage[msg.id]
              ? { ...reactionsByMessage[msg.id] }
              : {};
          }
        }
        for (const r of page.reactions) {
          const mid = r.messageId.toString();
          if (
            messagesById[mid]?.deletedAt !== null &&
            messagesById[mid]?.deletedAt !== undefined
          ) {
            continue;
          }
          const map = reactionsByMessage[mid]
            ? { ...reactionsByMessage[mid] }
            : {};
          map[r.userId] = r.emoji;
          reactionsByMessage[mid] = map;
        }

        const prev = s.timelines[channelId] ?? createEmptyTimeline();
        const incomingIds = rawMessages.map((m) => m.id);
        let messageIds: string[];
        let resetDisjoint = false;

        if (!isOlder && !isNewer) {
          if (!prev.initialized || prev.messageIds.length === 0) {
            messageIds = mergeSortedMessageIds([], incomingIds);
          } else {
            // Guard against creating an invisible timeline "hole" when refreshing after >pageSize new messages.
            const prevTail = prev.messageIds[prev.messageIds.length - 1];
            const incHead = incomingIds[0];
            const overlaps =
              (prevTail !== undefined && incomingIds.includes(prevTail)) ||
              (incHead !== undefined && prev.messageIds.includes(incHead));
            if (overlaps) {
              messageIds = mergeSortedMessageIds(prev.messageIds, incomingIds);
            } else {
              resetDisjoint = true;
              messageIds = mergeSortedMessageIds([], incomingIds);
            }
          }
        } else {
          messageIds = mergeSortedMessageIds(prev.messageIds, incomingIds);
        }

        return {
          ...s,
          messagesById,
          reactionsByMessage,
          timelines: {
            ...s.timelines,
            [channelId]: {
              ...prev,
              messageIds,
              olderCursor: isNewer
                ? prev.olderCursor
                : !isOlder && prev.initialized && !resetDisjoint
                  ? prev.olderCursor
                  : nextCursor,
              newerCursor: isNewer
                ? nextCursor
                : resetDisjoint
                  ? null
                  : prev.newerCursor,
              hasOlder: isNewer
                ? prev.hasOlder
                : !isOlder && prev.initialized && !resetDisjoint
                  ? prev.hasOlder
                  : nextCursor !== null,
              hasNewer: isNewer
                ? nextCursor !== null
                : resetDisjoint
                  ? false
                  : prev.hasNewer,
              isLoading: false,
              isLoadingOlder: false,
              isLoadingNewer: false,
              initialized: true,
              attempted: true,
              error: null,
            },
          },
        };
      });

      this.syncTracker.markHydrated(
        channelId,
        this.transport.getLastServerTimestampMs() ?? undefined,
      );

      const state = this.store.getState();
      const now = this.platform.now();
      return {
        messages: rawMessages.map((m) => selectEnrichedMessage(state, m, now)),
        nextCursor,
      };
    } catch (err) {
      const wrapped = wrapError(err, "Failed to fetch messages");
      this.store.update([CHAT_TOPICS.messages(channelId)], (s) => {
        const prev = s.timelines[channelId] ?? createEmptyTimeline();
        return {
          ...s,
          timelines: {
            ...s.timelines,
            [channelId]: {
              ...prev,
              isLoading: false,
              isLoadingOlder: false,
              isLoadingNewer: false,
              attempted: true,
              error: wrapped,
            },
          },
        };
      });
      throw wrapped;
    }
  }

  async fetchMessagesByIds(
    channelId: string,
    messageIds: readonly string[],
  ): Promise<ChatMessage[]> {
    if (messageIds.length === 0) return [];
    await this.subscriptions.ensureJoined(channelId);
    const collected: RawMessageRecord[] = [];
    for (let i = 0; i < messageIds.length; i += 100) {
      const chunk = messageIds.slice(i, i + 100);
      const resp = await this.transport.request(
        {
          case: "fetchMessagesByIds",
          value: {
            channelId: toBigIntId(channelId),
            messageIds: chunk.map(toBigIntId),
          },
        },
        "fetchMessagesByIdsResponse",
      );
      collected.push(...resp.messages.map(fromProtoMessage));
    }

    if (collected.length > 0) {
      this.store.update([CHAT_TOPICS.messages(channelId)], (s) => {
        const messagesById = { ...s.messagesById };
        for (const msg of collected) {
          messagesById[msg.id] = msg;
        }
        return { ...s, messagesById };
      });
    }

    const state = this.store.getState();
    const now = this.platform.now();
    return collected.map((m) => selectEnrichedMessage(state, m, now));
  }

  async syncChannel(
    channelId: string,
  ): Promise<{ reset: boolean; deltaCount: number }> {
    const cursor = this.syncTracker.getCursor(channelId);
    if (cursor === null) {
      await this.fetchMessages(channelId);
      return { reset: true, deltaCount: 0 };
    }

    await this.subscriptions.ensureJoined(channelId);

    this.store.update([CHAT_TOPICS.messages(channelId)], (s) => {
      const prev = s.timelines[channelId] ?? createEmptyTimeline();
      return {
        ...s,
        timelines: {
          ...s.timelines,
          [channelId]: { ...prev, isSyncing: true },
        },
      };
    });

    this.syncTracker.beginSync(channelId);
    let sinceMs = cursor;
    let cursorMsgId: bigint | undefined = undefined;
    let untilMs: bigint | undefined = undefined;
    let deltaCount = 0;

    try {
      while (true) {
        const resp = await this.transport.request(
          {
            case: "syncChannel",
            value: {
              channelId: toBigIntId(channelId),
              sinceTimestampMs: sinceMs,
              ...(cursorMsgId !== undefined
                ? { cursorMessageId: cursorMsgId }
                : {}),
              ...(untilMs !== undefined ? { untilTimestampMs: untilMs } : {}),
              limit: 100,
            },
          },
          "syncChannelResponse",
        );

        const nextAction = this.syncTracker.onSyncResponse(channelId, {
          resetRequired: resp.resetRequired,
          syncTimestampMs: resp.syncTimestampMs,
          nextSinceTimestampMs: resp.nextSinceTimestampMs,
          nextCursorMessageId: resp.nextCursorMessageId,
        });

        if (nextAction.action === "reset") {
          this.store.update([CHAT_TOPICS.messages(channelId)], (s) => ({
            ...s,
            timelines: {
              ...s.timelines,
              [channelId]: createEmptyTimeline(),
            },
          }));
          await this.fetchMessages(channelId);
          return { reset: true, deltaCount };
        }

        const rawMessages = resp.messages.map(fromProtoMessage);
        const referenced = resp.referencedMessages.map(fromProtoMessage);
        deltaCount += rawMessages.length;

        this.store.update(
          [
            CHAT_TOPICS.messages(channelId),
            CHAT_TOPICS.conversations,
            CHAT_TOPICS.channel(channelId),
          ],
          (s) => {
            const messagesById = { ...s.messagesById };
            for (const ref of referenced) {
              messagesById[ref.id] = ref;
            }
            for (const msg of rawMessages) {
              messagesById[msg.id] = msg;
            }

            const reactionsByMessage = { ...s.reactionsByMessage };
            for (const rd of resp.reactionDeltas) {
              const mid = rd.messageId.toString();
              const map = reactionsByMessage[mid]
                ? { ...reactionsByMessage[mid] }
                : {};
              if (rd.emoji) {
                map[rd.userId] = rd.emoji;
              } else {
                delete map[rd.userId];
              }
              reactionsByMessage[mid] = map;
            }
            // Clear cached reactions for any soft-deleted message in the delta window.
            for (const msg of rawMessages) {
              if (msg.deletedAt !== null) {
                delete reactionsByMessage[msg.id];
              }
            }

            const prev = s.timelines[channelId] ?? createEmptyTimeline();
            const messageIds = mergeSortedMessageIds(
              prev.messageIds,
              rawMessages.map((m) => m.id),
            );

            let conversationsById = s.conversationsById;
            let sortedConversationIds = s.sortedConversationIds;
            // SyncChannel responses are ordered by update time, not message creation ID.
            let latestRaw: RawMessageRecord | undefined;
            for (const m of rawMessages) {
              if (!latestRaw || compareSnowflakeAsc(m.id, latestRaw.id) > 0) {
                latestRaw = m;
              }
            }
            const conv = conversationsById[channelId];
            if (latestRaw && conv) {
              if (
                !conv.lastMessage ||
                compareSnowflakeAsc(latestRaw.id, conv.lastMessage.messageId) >=
                  0
              ) {
                const preview = buildPreviewFromMessage(
                  latestRaw,
                  s.usersById[latestRaw.senderId] ?? null,
                );
                conversationsById = {
                  ...conversationsById,
                  [channelId]: {
                    ...conv,
                    lastMessage: preview,
                    lastMessageSource: "reconciled",
                  },
                };
                sortedConversationIds =
                  sortConversationIdsByActivity(conversationsById);
              }
            }

            return {
              ...s,
              messagesById,
              reactionsByMessage,
              conversationsById,
              sortedConversationIds,
              timelines: {
                ...s.timelines,
                [channelId]: {
                  ...prev,
                  messageIds,
                  initialized: true,
                  attempted: true,
                  error: null,
                },
              },
            };
          },
        );

        if (nextAction.action === "complete") {
          return { reset: false, deltaCount };
        }

        sinceMs = nextAction.sinceTimestampMs;
        cursorMsgId = nextAction.cursorMessageId;
        untilMs = nextAction.untilTimestampMs;
      }
    } finally {
      this.store.update([CHAT_TOPICS.messages(channelId)], (s) => {
        const prev = s.timelines[channelId];
        if (!prev) return s;
        return {
          ...s,
          timelines: {
            ...s.timelines,
            [channelId]: { ...prev, isSyncing: false },
          },
        };
      });
    }
  }

  async sendMessage(
    channelId: string,
    input: SendMessageInput,
  ): Promise<ChatMessage> {
    return this.executeSendMessage(channelId, input);
  }

  async retryMessage(
    channelId: string,
    clientMsgId: string,
  ): Promise<ChatMessage> {
    const record = this.failedOptimisticInputs.get(clientMsgId);
    if (!record) {
      throw new ChatHouseError({
        code: "NOT_FOUND",
        message: `No failed optimistic message found for '${clientMsgId}'.`,
      });
    }
    return this.executeSendMessage(
      channelId,
      record.input,
      clientMsgId,
      record.uploadedBatch,
    );
  }

  discardFailedMessage(channelId: string, clientMsgId: string): void {
    this.failedOptimisticInputs.delete(clientMsgId);
    this.earlyConfirmedByClientId.delete(clientMsgId);
    const existing = this.store.getState().optimisticByClientId[clientMsgId];
    if (existing) {
      for (const att of existing.attachments) {
        if (att.objectKey.startsWith("local:")) {
          this.blobs.evict(att.objectKey);
        }
      }
    }
    this.store.update([CHAT_TOPICS.messages(channelId)], (s) => {
      if (!s.optimisticByClientId[clientMsgId]) return s;
      const nextOpt = { ...s.optimisticByClientId };
      delete nextOpt[clientMsgId];
      const prev = s.timelines[channelId];
      return {
        ...s,
        optimisticByClientId: nextOpt,
        timelines: prev
          ? {
              ...s.timelines,
              [channelId]: {
                ...prev,
                optimisticIds: prev.optimisticIds.filter(
                  (id) => id !== clientMsgId,
                ),
              },
            }
          : s.timelines,
      };
    });
  }

  async editMessage(
    channelId: string,
    messageId: string,
    newContent: string,
  ): Promise<void> {
    const previous = this.store.getState().messagesById[messageId];
    if (previous) {
      this.store.update(
        [CHAT_TOPICS.messages(channelId), CHAT_TOPICS.message(messageId)],
        (s) => ({
          ...s,
          messagesById: {
            ...s.messagesById,
            [messageId]: {
              ...previous,
              content: newContent,
              editedAt: this.platform.now(),
            },
          },
        }),
      );
    }

    try {
      await this.subscriptions.ensureJoined(channelId);
      const sendEdit = () =>
        this.transport.request(
          {
            case: "editMessage",
            value: {
              channelId: toBigIntId(channelId),
              messageId: toBigIntId(messageId),
              newContent,
            },
          },
          "editMessageAck",
        );

      let ack;
      try {
        ack = await sendEdit();
      } catch (err) {
        if (this.shouldRetryRecentMessageNotFound(err, messageId)) {
          await delayMs(RECENT_MESSAGE_RETRY_DELAY_MS);
          ack = await sendEdit();
        } else {
          throw err;
        }
      }

      this.store.update(
        [CHAT_TOPICS.messages(channelId), CHAT_TOPICS.message(messageId)],
        (s) => {
          const cur = s.messagesById[messageId];
          if (!cur) return s;
          return {
            ...s,
            messagesById: {
              ...s.messagesById,
              [messageId]: {
                ...cur,
                content: newContent,
                editedAt: Number(ack.editedAt),
              },
            },
          };
        },
      );
    } catch (err) {
      if (previous) {
        this.store.update(
          [CHAT_TOPICS.messages(channelId), CHAT_TOPICS.message(messageId)],
          (s) => ({
            ...s,
            messagesById: { ...s.messagesById, [messageId]: previous },
          }),
        );
      }
      throw err;
    }
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    const previous = this.store.getState().messagesById[messageId];
    const previousReactions =
      this.store.getState().reactionsByMessage[messageId];
    if (previous) {
      this.store.update(
        [
          CHAT_TOPICS.messages(channelId),
          CHAT_TOPICS.message(messageId),
          CHAT_TOPICS.reactions(messageId),
        ],
        (s) => {
          const reactionsByMessage = { ...s.reactionsByMessage };
          delete reactionsByMessage[messageId];
          return {
            ...s,
            reactionsByMessage,
            messagesById: {
              ...s.messagesById,
              [messageId]: {
                ...previous,
                content: "",
                attachments: [],
                deletedAt: this.platform.now(),
              },
            },
          };
        },
      );
    }

    try {
      await this.subscriptions.ensureJoined(channelId);
      const sendDelete = () =>
        this.transport.request(
          {
            case: "deleteMessage",
            value: {
              channelId: toBigIntId(channelId),
              messageId: toBigIntId(messageId),
            },
          },
          "deleteMessageAck",
        );

      let ack;
      try {
        ack = await sendDelete();
      } catch (err) {
        if (this.shouldRetryRecentMessageNotFound(err, messageId)) {
          await delayMs(RECENT_MESSAGE_RETRY_DELAY_MS);
          ack = await sendDelete();
        } else {
          throw err;
        }
      }

      this.applyMessageDeleted(channelId, messageId, Number(ack.deletedAt));
    } catch (err) {
      if (previous) {
        this.store.update(
          [
            CHAT_TOPICS.messages(channelId),
            CHAT_TOPICS.message(messageId),
            CHAT_TOPICS.reactions(messageId),
          ],
          (s) => ({
            ...s,
            messagesById: { ...s.messagesById, [messageId]: previous },
            reactionsByMessage: previousReactions
              ? { ...s.reactionsByMessage, [messageId]: previousReactions }
              : s.reactionsByMessage,
          }),
        );
      }
      throw err;
    }
  }

  async forwardMessage(
    sourceChannelId: string,
    sourceMessageId: string,
    targetChannelIds: readonly string[],
  ): Promise<ForwardMessageResult[]> {
    // Ensure the active connection is joined to both the source and every target channel.
    await this.subscriptions.ensureJoined([
      sourceChannelId,
      ...targetChannelIds,
    ]);

    const targets = targetChannelIds.map((channelId) => ({
      channelId: toBigIntId(channelId),
      clientMsgId: generateId(),
    }));
    const ack = await this.transport.request(
      {
        case: "forwardMessage",
        value: {
          sourceChannelId: toBigIntId(sourceChannelId),
          sourceMessageId: toBigIntId(sourceMessageId),
          targets,
        },
      },
      "forwardMessageAck",
    );

    return ack.results.map((r) => ({
      targetChannelId: r.targetChannelId.toString(),
      clientMsgId: r.clientMsgId,
      messageId: fromOptionalBigIntId(r.messageId),
      error:
        r.errorCode !== undefined
          ? classifyProtocolError(
              r.errorCode,
              `Forward failed with code ${r.errorCode}`,
            )
          : null,
    }));
  }

  // ---------------------------------------------------------------------------
  // Reactions
  // ---------------------------------------------------------------------------

  async addReaction(
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<void> {
    const userId = this.store.getState().currentUserId;
    const prevEmoji = userId
      ? this.store.getState().reactionsByMessage[messageId]?.[userId]
      : undefined;

    if (userId) {
      this.applyReactionDelta(channelId, messageId, userId, emoji);
    }

    try {
      await this.subscriptions.ensureJoined(channelId);
      await this.transport.request(
        {
          case: "upsertReaction",
          value: {
            channelId: toBigIntId(channelId),
            messageId: toBigIntId(messageId),
            reaction: emoji,
          },
        },
        "upsertReactionAck",
      );
    } catch (err) {
      if (userId) {
        this.applyReactionDelta(
          channelId,
          messageId,
          userId,
          prevEmoji ?? null,
        );
      }
      throw err;
    }
  }

  async removeReaction(channelId: string, messageId: string): Promise<void> {
    const userId = this.store.getState().currentUserId;
    const prevEmoji = userId
      ? this.store.getState().reactionsByMessage[messageId]?.[userId]
      : undefined;

    if (userId) {
      this.applyReactionDelta(channelId, messageId, userId, null);
    }

    try {
      await this.subscriptions.ensureJoined(channelId);
      await this.transport.request(
        {
          case: "removeReaction",
          value: {
            channelId: toBigIntId(channelId),
            messageId: toBigIntId(messageId),
          },
        },
        "removeReactionAck",
      );
    } catch (err) {
      if (userId && prevEmoji) {
        this.applyReactionDelta(channelId, messageId, userId, prevEmoji);
      }
      throw err;
    }
  }

  async toggleReaction(
    channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<void> {
    const userId = this.store.getState().currentUserId;
    const current = userId
      ? this.store.getState().reactionsByMessage[messageId]?.[userId]
      : undefined;
    if (current === emoji) {
      await this.removeReaction(channelId, messageId);
    } else {
      await this.addReaction(channelId, messageId, emoji);
    }
  }

  // ---------------------------------------------------------------------------
  // Typing, Presence & Receipts
  // ---------------------------------------------------------------------------

  sendTyping(channelId: string): void {
    const config = this.store.getState().config;
    if (config && !config.typingIndicatorsEnabled) return;
    if (!this.transport.isConnected()) return;
    if (!this.subscriptions.getJoinedChannelIds().has(channelId)) return;

    const now = this.platform.now();
    const last = this.lastTypingSentAt.get(channelId) ?? 0;
    if (now - last < TYPING_THROTTLE_MS) return;
    this.lastTypingSentAt.set(channelId, now);

    this.transport.sendFireAndForget({
      case: "typingIndicator",
      value: { channelId: toBigIntId(channelId) },
    });
  }

  async checkPresence(channelId: string, userId: string): Promise<boolean> {
    await this.subscriptions.ensureJoined(channelId);
    const resp = await this.transport.request(
      {
        case: "checkPresence",
        value: { channelId: toBigIntId(channelId), userId },
      },
      "checkPresenceResponse",
    );
    this.store.update([CHAT_TOPICS.presence(channelId)], (s) => {
      const prev = s.presenceByChannel[channelId] ?? {
        onlineCount: 0,
        knownOnline: {},
      };
      return {
        ...s,
        presenceByChannel: {
          ...s.presenceByChannel,
          [channelId]: {
            ...prev,
            knownOnline: { ...prev.knownOnline, [userId]: resp.isOnline },
          },
        },
      };
    });
    return resp.isOnline;
  }

  async markChannelRead(
    channelId: string,
    lastReadMessageId: string,
  ): Promise<void> {
    // Ignore temporary optimistic IDs until the message has a confirmed server ID.
    if (!isValidSnowflake(lastReadMessageId)) {
      return;
    }

    if (!this.transport.isConnected()) {
      return;
    }

    const state = this.store.getState();
    const prevConv = state.conversationsById[channelId];
    const prevWm = state.watermarksByChannel[channelId];
    const existing = maxSnowflake(
      this.dispatchedReadByChannel.get(channelId),
      maxSnowflake(prevWm?.myReadMessageId, prevConv?.lastReadMessageId),
    );
    if (existing && compareSnowflakeAsc(lastReadMessageId, existing) <= 0) {
      return;
    }

    this.dispatchedReadByChannel.set(channelId, lastReadMessageId);
    const prevConvRead = prevConv?.lastReadMessageId ?? null;
    const prevUnreadCount = prevConv?.unreadCount ?? 0;
    const prevHasUnread = prevConv?.hasUnread ?? false;
    const prevLocalReadWatermark = prevConv?.localReadWatermarkId ?? null;
    const prevMyRead = prevWm?.myReadMessageId ?? null;

    this.store.update(
      [
        CHAT_TOPICS.conversations,
        CHAT_TOPICS.channel(channelId),
        CHAT_TOPICS.watermarks(channelId),
      ],
      (s) => {
        const conv = s.conversationsById[channelId];
        const wm = s.watermarksByChannel[channelId] ?? {
          myReadMessageId: null,
          myReceivedMessageId: null,
          peerReadByUser: {},
          peerReceivedByUser: {},
        };
        const caughtUp =
          !conv?.lastMessage ||
          compareSnowflakeAsc(
            lastReadMessageId,
            conv.lastMessage.messageId,
          ) >= 0;
        return {
          ...s,
          conversationsById: conv
            ? {
                ...s.conversationsById,
                [channelId]: {
                  ...conv,
                  lastReadMessageId:
                    maxSnowflake(conv.lastReadMessageId, lastReadMessageId) ??
                    lastReadMessageId,
                  ...(caughtUp
                    ? {
                        unreadCount: 0,
                        hasUnread: false,
                        localReadWatermarkId: lastReadMessageId,
                      }
                    : {}),
                },
              }
            : s.conversationsById,
          watermarksByChannel: {
            ...s.watermarksByChannel,
            [channelId]: {
              ...wm,
              myReadMessageId:
                maxSnowflake(wm.myReadMessageId, lastReadMessageId) ??
                lastReadMessageId,
            },
          },
        };
      },
    );

    try {
      await this.subscriptions.ensureJoined(channelId);
      await this.transport.request(
        {
          case: "markChannelRead",
          value: {
            channelId: toBigIntId(channelId),
            lastReadMessageId: toBigIntId(lastReadMessageId),
          },
        },
        "markChannelReadAck",
      );
    } catch (err) {
      if (this.dispatchedReadByChannel.get(channelId) === lastReadMessageId) {
        if (existing) {
          this.dispatchedReadByChannel.set(channelId, existing);
        } else {
          this.dispatchedReadByChannel.delete(channelId);
        }
        this.store.update(
          [
            CHAT_TOPICS.conversations,
            CHAT_TOPICS.channel(channelId),
            CHAT_TOPICS.watermarks(channelId),
          ],
          (s) => {
            const conv = s.conversationsById[channelId];
            const wm = s.watermarksByChannel[channelId];
            const shouldRevertWm = wm?.myReadMessageId === lastReadMessageId;
            const shouldRevertConv =
              conv?.lastReadMessageId === lastReadMessageId;
            if (!shouldRevertWm && !shouldRevertConv) return s;
            return {
              ...s,
              conversationsById:
                conv && shouldRevertConv
                  ? {
                      ...s.conversationsById,
                      [channelId]: {
                        ...conv,
                        lastReadMessageId: prevConvRead,
                        unreadCount: Math.max(
                          conv.unreadCount,
                          prevUnreadCount,
                        ),
                        hasUnread: conv.hasUnread || prevHasUnread,
                        localReadWatermarkId: prevLocalReadWatermark,
                      },
                    }
                  : s.conversationsById,
              watermarksByChannel:
                wm && shouldRevertWm
                  ? {
                      ...s.watermarksByChannel,
                      [channelId]: {
                        ...wm,
                        myReadMessageId: prevMyRead,
                      },
                    }
                  : s.watermarksByChannel,
            };
          },
        );
      }
      throw err;
    }
  }

  async markChannelReceived(
    channelId: string,
    lastReceivedMessageId: string,
  ): Promise<void> {
    if (!isValidSnowflake(lastReceivedMessageId)) {
      return;
    }

    if (!this.transport.isConnected()) {
      return;
    }

    const state = this.store.getState();
    const prevMyReceived =
      state.watermarksByChannel[channelId]?.myReceivedMessageId ?? null;
    const existing = maxSnowflake(
      prevMyReceived,
      state.conversationsById[channelId]?.lastReceivedMessageId,
    );
    if (existing && compareSnowflakeAsc(lastReceivedMessageId, existing) <= 0) {
      return;
    }

    this.store.update([CHAT_TOPICS.watermarks(channelId)], (s) => {
      const prevWm = s.watermarksByChannel[channelId] ?? {
        myReadMessageId: null,
        myReceivedMessageId: null,
        peerReadByUser: {},
        peerReceivedByUser: {},
      };
      return {
        ...s,
        watermarksByChannel: {
          ...s.watermarksByChannel,
          [channelId]: {
            ...prevWm,
            myReceivedMessageId:
              maxSnowflake(prevWm.myReceivedMessageId, lastReceivedMessageId) ??
              lastReceivedMessageId,
          },
        },
      };
    });

    try {
      await this.subscriptions.ensureJoined(channelId);
      await this.transport.request(
        {
          case: "markChannelReceived",
          value: {
            channelId: toBigIntId(channelId),
            lastReceivedMessageId: toBigIntId(lastReceivedMessageId),
          },
        },
        "markChannelReceivedAck",
      );
    } catch (err) {
      this.store.update([CHAT_TOPICS.watermarks(channelId)], (s) => {
        const wm = s.watermarksByChannel[channelId];
        if (!wm || wm.myReceivedMessageId !== lastReceivedMessageId) return s;
        return {
          ...s,
          watermarksByChannel: {
            ...s.watermarksByChannel,
            [channelId]: {
              ...wm,
              myReceivedMessageId: prevMyReceived,
            },
          },
        };
      });
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Uploads, Media, Push Devices & Muting
  // ---------------------------------------------------------------------------

  async uploadAttachments(
    channelId: string,
    files: readonly AttachmentInput[],
    options?: {
      onProgress?: (progress: UploadProgress) => void;
      signal?: AbortSignal;
    },
  ): Promise<CompletedUploadBatch> {
    return this.uploadAttachmentsInternal(channelId, files, options);
  }

  private async uploadAttachmentsInternal(
    channelId: string,
    files: readonly AttachmentInput[],
    options?: {
      onProgress?: (progress: UploadProgress) => void;
      signal?: AbortSignal;
      rekeyFromKeys?: readonly string[];
    },
  ): Promise<CompletedUploadBatch> {
    const config = this.store.getState().config;
    const batch = await executeDirectUploadBatch({
      inputs: files,
      limits: config
        ? {
            maxFileSizeBytes: config.fileSizeLimitBytes,
            maxAttachmentsPerItem: config.attachmentsLimitPerMessage,
            allowedMimeTypes: config.attachmentTypeAllowlist,
          }
        : undefined,
      negotiate: (proposals) =>
        this.http.post<UploadNegotiateResponse>("/v1/uploads/batch", {
          channelId,
          files: proposals,
        }),
      platform: this.platform,
      onProgress: options?.onProgress,
      onBlobUploaded: (objectKey, blob, fileIndex) => {
        const localKey = options?.rekeyFromKeys?.[fileIndex];
        if (localKey && this.blobs.rekeyBlob(localKey, objectKey)) {
          return;
        }
        this.blobs.seedBlob(objectKey, blob);
      },
      signal: options?.signal,
    });
    return batch;
  }

  async acquireAttachmentUrl(
    objectKey: string,
    signal?: AbortSignal,
  ): Promise<{ url: string; blob?: Blob; release: () => void }> {
    return this.blobs.acquireUrl(objectKey, signal);
  }

  /** Resolves a direct download URL for an attachment. */
  async getAttachmentDownloadUrl(
    objectKey: string,
    signal?: AbortSignal,
  ): Promise<ResolvedSignedUrl> {
    return this.blobs.getDownloadUrl(objectKey, signal);
  }

  async registerPushDevice(
    deviceToken: string,
    platform: PushPlatform,
  ): Promise<{
    deviceToken: string;
    platform: PushPlatform;
    updatedAt: string;
  }> {
    return this.http.post("/v1/devices", { deviceToken, platform });
  }

  async unregisterPushDevice(deviceToken: string): Promise<void> {
    await this.http.delete("/v1/devices", { deviceToken });
  }

  async muteChannel(
    channelId: string,
    until: Date | number | string | "forever",
  ): Promise<{ channelId: string; mutedUntil: number | null }> {
    const iso = resolveMuteUntilIso(until, this.platform.now());
    const resp = await this.http.patch<{
      channelId: string;
      mutedUntil: string | null;
    }>(`/v1/channels/${encodeURIComponent(channelId)}/mute`, {
      mutedUntil: iso,
    });
    const mutedUntilMs = resp.mutedUntil ? Date.parse(resp.mutedUntil) : null;
    this.updateLocalMute(channelId, mutedUntilMs);
    return { channelId: resp.channelId, mutedUntil: mutedUntilMs };
  }

  async unmuteChannel(
    channelId: string,
  ): Promise<{ channelId: string; mutedUntil: null }> {
    await this.http.patch(
      `/v1/channels/${encodeURIComponent(channelId)}/mute`,
      {
        mutedUntil: null,
      },
    );
    this.updateLocalMute(channelId, null);
    return { channelId, mutedUntil: null };
  }

  // ---------------------------------------------------------------------------
  // Internal Send, Socket & Event Handling
  // ---------------------------------------------------------------------------

  private async executeSendMessage(
    channelId: string,
    input: SendMessageInput,
    reuseClientMsgId?: string,
    cachedBatch?: CompletedUploadBatch,
  ): Promise<ChatMessage> {
    const content = input.text ?? "";
    const hasFiles = Boolean(input.files && input.files.length > 0);
    const hasPreuploaded = Boolean(
      input.preuploaded && input.preuploaded.objectKeys.length > 0,
    );

    if (!content.trim() && !hasFiles && !hasPreuploaded) {
      throw new ChatHouseError({
        code: "VALIDATION_ERROR",
        message:
          "Message must contain non-empty text or at least one attachment.",
      });
    }

    const clientMsgId = reuseClientMsgId ?? generateId();
    const senderId = this.store.getState().currentUserId ?? "";
    const now = this.platform.now();

    const reusableBatch =
      cachedBatch &&
      Date.parse(cachedBatch.expiresAt) > now + UPLOAD_BATCH_EXPIRY_MARGIN_MS
        ? cachedBatch
        : undefined;
    const needsUpload = hasFiles && !reusableBatch;

    const localPreviewKeys: string[] = [];
    // Seed local preview attachments while uploading so image/voice bubbles don't render blank.
    const previewAttachments: MessageAttachment[] =
      reusableBatch?.attachments ??
      input.preuploaded?.attachments ??
      (needsUpload && input.files
        ? input.files.map((item, idx) => {
            const localKey = `local:${clientMsgId}:${idx}`;
            localPreviewKeys.push(localKey);
            const contentType = normalizeContentType(
              item.contentType ?? item.file.type,
            );
            const filename =
              item.filename ??
              (typeof File !== "undefined" && item.file instanceof File
                ? item.file.name
                : "attachment");
            const kind: AttachmentKind =
              item.imageMetadata || contentType.startsWith("image/")
                ? "image"
                : item.voiceMetadata || contentType.startsWith("audio/")
                  ? "voice"
                  : "file";
            this.blobs.seedBlob(localKey, item.file);
            return {
              objectKey: localKey,
              filename,
              contentType,
              sizeBytes: item.file.size,
              kind,
              ...(item.imageMetadata
                ? { imageMetadata: item.imageMetadata }
                : {}),
              ...(item.voiceMetadata
                ? { voiceMetadata: item.voiceMetadata }
                : {}),
            };
          })
        : []);

    const optimisticRecord: RawMessageRecord = {
      id: clientMsgId,
      clientMsgId,
      channelId,
      senderId,
      content,
      createdAt: now,
      editedAt: null,
      deletedAt: null,
      attachments: previewAttachments,
      metadata: sanitizeStringMetadata(input.metadata) as ChatMessageMetadata,
      replyToId: input.replyToMessageId ?? null,
      forwardedFrom: null,
      optimisticStatus: needsUpload ? "uploading" : "sending",
      uploadProgress: needsUpload ? 0 : undefined,
      error: undefined,
    };

    this.store.update([CHAT_TOPICS.messages(channelId)], (s) => {
      const prev = s.timelines[channelId] ?? createEmptyTimeline();
      const optimisticIds = prev.optimisticIds.includes(clientMsgId)
        ? prev.optimisticIds
        : [...prev.optimisticIds, clientMsgId];
      return {
        ...s,
        optimisticByClientId: {
          ...s.optimisticByClientId,
          [clientMsgId]: optimisticRecord,
        },
        timelines: {
          ...s.timelines,
          [channelId]: {
            ...prev,
            optimisticIds,
          },
        },
      };
    });

    let completedBatch: CompletedUploadBatch | undefined = reusableBatch;
    try {
      let uploadToken =
        reusableBatch?.uploadToken ?? input.preuploaded?.uploadToken;
      let attachedObjectKeys =
        reusableBatch?.objectKeys ?? input.preuploaded?.objectKeys ?? [];
      let uploadedAttachments =
        reusableBatch?.attachments ?? input.preuploaded?.attachments ?? [];

      if (needsUpload && input.files) {
        const batch = await this.uploadAttachmentsInternal(
          channelId,
          input.files,
          {
            signal: input.signal,
            rekeyFromKeys: localPreviewKeys,
            onProgress: (progress) => {
              input.onUploadProgress?.(progress);
              this.store.update([CHAT_TOPICS.messages(channelId)], (s) => {
                const cur = s.optimisticByClientId[clientMsgId];
                if (!cur) return s;
                return {
                  ...s,
                  optimisticByClientId: {
                    ...s.optimisticByClientId,
                    [clientMsgId]: {
                      ...cur,
                      uploadProgress: progress.overallProgress,
                    },
                  },
                };
              });
            },
          },
        );
        completedBatch = batch;
        uploadToken = batch.uploadToken;
        attachedObjectKeys = batch.objectKeys;
        uploadedAttachments = batch.attachments;
        // Evict any leftover local preview keys that were not rekeyed.
        for (const lk of localPreviewKeys) {
          this.blobs.evict(lk);
        }

        this.store.update([CHAT_TOPICS.messages(channelId)], (s) => {
          const cur = s.optimisticByClientId[clientMsgId];
          if (!cur) return s;
          return {
            ...s,
            optimisticByClientId: {
              ...s.optimisticByClientId,
              [clientMsgId]: {
                ...cur,
                attachments: uploadedAttachments,
                optimisticStatus: "sending",
                uploadProgress: 1,
              },
            },
          };
        });
      }

      await this.subscriptions.ensureJoined(channelId);
      const ack = await this.transport.request(
        {
          case: "sendMessage",
          value: {
            clientMsgId,
            channelId: toBigIntId(channelId),
            content,
            ...(uploadToken ? { uploadToken } : {}),
            attachedObjectKeys,
            metadata: sanitizeStringMetadata(input.metadata),
            ...(input.replyToMessageId
              ? { replyToMessageId: toBigIntId(input.replyToMessageId) }
              : {}),
          },
        },
        "sendMessageAck",
      );

      const confirmedId = ack.messageId.toString();
      this.failedOptimisticInputs.delete(clientMsgId);
      this.earlyConfirmedByClientId.delete(clientMsgId);

      // Promote optimistic record to confirmed message ID (broadcast may already have reconciled it).
      this.store.update(
        [
          CHAT_TOPICS.messages(channelId),
          CHAT_TOPICS.conversations,
          CHAT_TOPICS.channel(channelId),
        ],
        (s) => {
          const nextOpt = { ...s.optimisticByClientId };
          delete nextOpt[clientMsgId];
          const prev = s.timelines[channelId] ?? createEmptyTimeline();
          const confirmedRecord: RawMessageRecord = s.messagesById[
            confirmedId
          ] ?? {
            ...optimisticRecord,
            id: confirmedId,
            attachments: uploadedAttachments,
            optimisticStatus: undefined,
            uploadProgress: undefined,
            error: undefined,
          };

          const messagesById = {
            ...s.messagesById,
            [confirmedId]: confirmedRecord,
          };
          const messageIds = mergeSortedMessageIds(prev.messageIds, [
            confirmedId,
          ]);
          const optimisticIds = prev.optimisticIds.filter(
            (id) => id !== clientMsgId,
          );

          let conversationsById = s.conversationsById;
          let sortedConversationIds = s.sortedConversationIds;
          const conv = conversationsById[channelId];
          if (
            conv &&
            (!conv.lastMessage ||
              compareSnowflakeAsc(confirmedId, conv.lastMessage.messageId) >= 0)
          ) {
            conversationsById = {
              ...conversationsById,
              [channelId]: {
                ...conv,
                lastMessage: buildPreviewFromMessage(
                  confirmedRecord,
                  s.usersById[confirmedRecord.senderId] ?? null,
                ),
                lastMessageSource: "live",
              },
            };
            sortedConversationIds =
              sortConversationIdsByActivity(conversationsById);
          }

          return {
            ...s,
            messagesById,
            optimisticByClientId: nextOpt,
            conversationsById,
            sortedConversationIds,
            timelines: {
              ...s.timelines,
              [channelId]: { ...prev, messageIds, optimisticIds },
            },
          };
        },
      );

      const state = this.store.getState();
      return selectEnrichedMessage(
        state,
        state.messagesById[confirmedId]!,
        this.platform.now(),
      );
    } catch (err) {
      // If MessageEvent already arrived and reconciled this send before the socket dropped pre-Ack,
      // treat the send as succeeded rather than reverting an already-delivered message to "failed".
      const earlyConfirmedId = this.earlyConfirmedByClientId.get(clientMsgId);
      if (earlyConfirmedId) {
        this.failedOptimisticInputs.delete(clientMsgId);
        this.earlyConfirmedByClientId.delete(clientMsgId);
        for (const lk of localPreviewKeys) {
          this.blobs.evict(lk);
        }
        const state = this.store.getState();
        const confirmed = state.messagesById[earlyConfirmedId];
        if (confirmed) {
          return selectEnrichedMessage(state, confirmed, this.platform.now());
        }
      }

      const wrapped = wrapError(err, "Failed to send message");
      // Preserve both the original `clientMsgId` AND any completed upload batch for idempotent retries.
      this.failedOptimisticInputs.set(clientMsgId, {
        input,
        uploadedBatch: completedBatch,
      });
      this.store.update([CHAT_TOPICS.messages(channelId)], (s) => {
        const cur = s.optimisticByClientId[clientMsgId];
        if (!cur) return s;
        return {
          ...s,
          optimisticByClientId: {
            ...s.optimisticByClientId,
            [clientMsgId]: {
              ...cur,
              optimisticStatus: "failed",
              error: wrapped,
            },
          },
        };
      });
      throw wrapped;
    }
  }

  private shouldRetryRecentMessageNotFound(
    err: unknown,
    messageId: string,
  ): boolean {
    if (!(err instanceof ChatHouseError) || err.code !== "NOT_FOUND")
      return false;
    try {
      const createdMs = snowflakeToTimestampMs(messageId);
      return this.platform.now() - createdMs < RECENT_MESSAGE_RETRY_AGE_MS;
    } catch {
      return false;
    }
  }

  private async handleSocketConnected(isReconnect: boolean): Promise<void> {
    const tasks: Array<Promise<unknown>> = [];
    if (!this.store.getState().config) {
      tasks.push(
        this.loadConfig().catch((err) =>
          this.logger.warn("Config load failed", { error: String(err) }),
        ),
      );
    }
    if (!this.store.getState().currentUser) {
      tasks.push(
        this.loadCurrentUser().catch((err) =>
          this.logger.warn("Current user load failed", { error: String(err) }),
        ),
      );
    }
    await Promise.all(tasks);

    // Re-subscribe to all active, inbox, and background channels.
    await this.subscriptions.onConnected();

    if (isReconnect) {
      // Pace delta recovery through BackgroundQueryScheduler so reconnect sync stays smooth.
      const hydrated = this.syncTracker.getHydratedChannelIds();
      // Prioritize currently open/active channels first!
      const ordered = [...hydrated].sort((a, b) => {
        const aActive = this.subscriptions.isActiveChannel(a) ? 0 : 1;
        const bActive = this.subscriptions.isActiveChannel(b) ? 0 : 1;
        return aActive - bActive;
      });
      for (const cid of ordered) {
        void this.scheduler
          .schedule(() => this.syncChannel(cid), `sync:${cid}`)
          .catch((err) => {
            if (!(err instanceof ChatHouseError && err.code === "ABORTED")) {
              this.logger.warn(`SyncChannel failed for ${cid}`, {
                error: String(err),
              });
            }
          });
      }
      if (this.store.getState().inbox.initialized) {
        void this.rehydrateInboxPagesOnReconnect();
      } else {
        void this.reconcileInboxDmPeers();
      }
    } else if (this.behavior.hydrateAllConversations) {
      void this.fetchAllConversations().catch(() => {});
    }
  }

  private async drainRemainingInboxPages(
    startCursor: string,
    pageSize: number,
    remainingPages: number,
  ): Promise<void> {
    let cursor: string | null = startCursor;
    let left = remainingPages;
    while (
      cursor &&
      left > 0 &&
      !this.destroyed &&
      this.transport.isConnected()
    ) {
      const currentCursor: string = cursor;
      try {
        const page: {
          conversations: Conversation[];
          nextCursor: string | null;
        } = await this.scheduler.schedule(
          () =>
            this.fetchConversationsPage({
              limit: pageSize,
              beforeCursor: currentCursor,
              autoDrain: false,
              reconcileDmPeers: false,
            }),
          `conversations:drain:${currentCursor}`,
        );
        if (
          !page.nextCursor ||
          compareSnowflakeAsc(page.nextCursor, currentCursor) >= 0
        ) {
          break;
        }
        cursor = page.nextCursor;
        left -= 1;
      } catch {
        break;
      }
    }
    if (!this.destroyed && this.transport.isConnected()) {
      void this.reconcileInboxDmPeers();
    }
  }

  private async rehydrateInboxPagesOnReconnect(): Promise<void> {
    const pagesToRefresh = Math.max(1, this.loadedInboxPages);
    let cursor: string | null = null;
    for (let i = 0; i < pagesToRefresh; i++) {
      if (this.destroyed || !this.transport.isConnected()) break;
      const cur: string | null = cursor;
      try {
        const page: {
          conversations: Conversation[];
          nextCursor: string | null;
        } = await this.scheduler.schedule(
          () =>
            this.fetchConversationsPage({
              limit: 100,
              beforeCursor: cur,
              autoDrain: false,
              reconcileDmPeers: false,
              preservePageCount: true,
            }),
          `inbox:reconnect:${cur ?? "page1"}`,
        );
        if (
          !page.nextCursor ||
          (cur !== null && compareSnowflakeAsc(page.nextCursor, cur) >= 0)
        ) {
          break;
        }
        cursor = page.nextCursor;
      } catch {
        break;
      }
    }
    if (!this.destroyed && this.transport.isConnected()) {
      void this.reconcileInboxDmPeers();
    }
  }

  private async reconcileInboxDmPeers(): Promise<void> {
    if (!this.transport.isConnected()) return;
    const state = this.store.getState();
    const dmIds: string[] = [];
    const liveLimit = this.behavior.liveInboxChannels;
    for (
      let i = 0;
      i < state.sortedConversationIds.length && i < liveLimit;
      i++
    ) {
      const cid = state.sortedConversationIds[i]!;
      if (state.conversationsById[cid]?.channelType === "dm") {
        dmIds.push(cid);
      }
    }
    if (dmIds.length === 0) return;
    try {
      await this.subscriptions.flushNow();
      await this.scheduler.schedule(
        () => this.fetchDmPeers(dmIds),
        `dmPeers:${dmIds.join(",")}`,
      );
    } catch {
      // Best-effort presence/watermark reconciliation
    }
  }

  private scheduleReplyParentFetch(channelId: string, parentId: string): void {
    const key = `${channelId}:${parentId}`;
    if (this.requestedReplyParents.has(key)) return;
    this.requestedReplyParents.add(key);

    let set = this.pendingReplyParents.get(channelId);
    if (!set) {
      set = new Set();
      this.pendingReplyParents.set(channelId, set);
    }
    set.add(parentId);

    if (this.replyParentTimers.has(channelId)) return;
    const timer = setTimeout(() => {
      this.replyParentTimers.delete(channelId);
      const ids = Array.from(this.pendingReplyParents.get(channelId) ?? []);
      this.pendingReplyParents.delete(channelId);
      if (ids.length === 0 || !this.transport.isConnected()) return;
      void this.fetchMessagesByIds(channelId, ids).catch(() => {
        for (const id of ids) {
          this.requestedReplyParents.delete(`${channelId}:${id}`);
        }
      });
    }, REPLY_PARENT_BATCH_WINDOW_MS);
    this.replyParentTimers.set(channelId, timer);
  }

  private clearReplyParentBatchers(): void {
    for (const timer of this.replyParentTimers.values()) {
      clearTimeout(timer);
    }
    this.replyParentTimers.clear();
    this.pendingReplyParents.clear();
    this.requestedReplyParents.clear();
  }

  private handleServerEvent(frame: ServerFrame): void {
    const p = frame.payload;
    switch (p.case) {
      case "messageEvent": {
        const raw = fromProtoMessage(p.value);
        this.handleIncomingMessage(raw);
        break;
      }
      case "messageDeletedEvent": {
        this.applyMessageDeleted(
          p.value.channelId.toString(),
          p.value.messageId.toString(),
          Number(p.value.deletedAt),
        );
        break;
      }
      case "reactionUpdatedEvent": {
        const channelId = p.value.channelId.toString();
        const messageId = p.value.messageId.toString();
        const emoji = p.value.reaction ?? null;
        this.applyReactionDelta(channelId, messageId, p.value.userId, emoji);
        this.emit("reaction:updated", {
          channelId,
          messageId,
          userId: p.value.userId,
          emoji,
        });
        break;
      }
      case "typingEvent": {
        const channelId = p.value.channelId.toString();
        const userId = p.value.userId;
        if (userId === this.store.getState().currentUserId) return;
        this.recordUserTyping(channelId, userId);
        break;
      }
      case "presenceEvent": {
        const channelId = p.value.channelId.toString();
        const userId = p.value.userId;
        const joined = isPresenceJoined(p.value.action);
        const onlineCount = p.value.channelOnlineCount;
        this.store.update(
          [
            CHAT_TOPICS.presence(channelId),
            CHAT_TOPICS.channel(channelId),
            CHAT_TOPICS.conversations,
          ],
          (s) => {
            const prev = s.presenceByChannel[channelId] ?? {
              onlineCount: 0,
              knownOnline: {},
            };
            let conversationsById = s.conversationsById;
            const conv = conversationsById[channelId];
            if (conv?.otherUser && conv.otherUser.userId === userId) {
              conversationsById = {
                ...conversationsById,
                [channelId]: {
                  ...conv,
                  otherUser: { ...conv.otherUser, isOnline: joined },
                },
              };
            }
            return {
              ...s,
              conversationsById,
              presenceByChannel: {
                ...s.presenceByChannel,
                [channelId]: {
                  onlineCount,
                  knownOnline: { ...prev.knownOnline, [userId]: joined },
                },
              },
            };
          },
        );
        this.emit("presence:change", {
          channelId,
          userId,
          action: joined ? "joined" : "left",
          onlineCount,
        });
        break;
      }
      case "channelCreatedEvent": {
        const conv = fromProtoConversation(p.value, "live");
        this.upsertConversations([conv]);
        this.reconcileAutoLeases();
        this.emit("channel:created", { conversation: conv });
        break;
      }
      case "channelMetadataUpdatedEvent": {
        const channelId = p.value.channelId.toString();
        const metadata = { ...p.value.metadata } as ChatChannelMetadata;
        this.store.update(
          [CHAT_TOPICS.conversations, CHAT_TOPICS.channel(channelId)],
          (s) => {
            const conv = s.conversationsById[channelId];
            if (!conv) return s;
            return {
              ...s,
              conversationsById: {
                ...s.conversationsById,
                [channelId]: { ...conv, metadata },
              },
            };
          },
        );
        this.emit("channel:updated", {
          channelId,
          updatedByUserId: p.value.updatedByUserId,
          metadata,
        });
        break;
      }
      case "memberLeftEvent": {
        const channelId = p.value.channelId.toString();
        const userId = p.value.userId;
        this.store.update([CHAT_TOPICS.members(channelId)], (s) => {
          const prev = s.membersByChannel[channelId];
          if (!prev) return s;
          return {
            ...s,
            membersByChannel: {
              ...s.membersByChannel,
              [channelId]: {
                ...prev,
                members: prev.members.filter((m) => m.userId !== userId),
                totalMembers: Math.max(0, prev.totalMembers - 1),
              },
            },
          };
        });
        this.emit("member:left", { channelId, userId });
        break;
      }
      case "channelDeletedEvent": {
        const channelId = p.value.channelId.toString();
        this.removeChannelLocally(channelId);
        this.emit("channel:deleted", {
          channelId,
          deletedByUserId: p.value.deletedByUserId,
        });
        break;
      }
      case "userProfileUpdatedEvent": {
        this.applyUserProfileUpdate(
          p.value.userId,
          p.value.displayName ?? null,
          p.value.avatarUrl ?? null,
        );
        break;
      }
      case "userMetadataUpdatedEvent": {
        const metadata = { ...p.value.metadata } as ChatUserMetadata;
        this.store.update([CHAT_TOPICS.currentUser], (s) => {
          if (s.currentUser && s.currentUser.userId === p.value.userId) {
            return { ...s, currentUser: { ...s.currentUser, metadata } };
          }
          return s;
        });
        break;
      }
      case "readReceiptEvent": {
        const channelId = p.value.channelId.toString();
        const userId = p.value.userId;
        const msgId = p.value.lastReadMessageId.toString();
        this.applyReceiptEvent("read", channelId, userId, msgId);
        this.emit("receipt:read", {
          channelId,
          userId,
          lastReadMessageId: msgId,
        });
        break;
      }
      case "deliveryReceiptEvent": {
        const channelId = p.value.channelId.toString();
        const userId = p.value.userId;
        const msgId = p.value.lastReceivedMessageId.toString();
        this.applyReceiptEvent("delivered", channelId, userId, msgId);
        this.emit("receipt:delivered", {
          channelId,
          userId,
          lastReceivedMessageId: msgId,
        });
        break;
      }
      case "error": {
        this.emit("error", {
          error: classifyProtocolError(p.value.errorCode, p.value.errorMessage),
        });
        break;
      }
      default:
        break;
    }
  }

  private handleIncomingMessage(raw: RawMessageRecord): void {
    const channelId = raw.channelId;
    const prevState = this.store.getState();
    const prevRecord = prevState.messagesById[raw.id];
    // Server broadcasts edits with `editedAt` populated even for unopened background channels.
    const isEdit = raw.editedAt !== null || Boolean(prevRecord);
    const currentUserId = prevState.currentUserId;
    const isMine = currentUserId !== null && raw.senderId === currentUserId;
    const isActiveChannel = this.subscriptions.isActiveChannel(channelId);

    // Clear sender's typing indicator immediately upon message arrival (per Cloud Chat spec).
    this.clearUserTyping(channelId, raw.senderId);
    if (!isMine && !isEdit && raw.senderId) {
      this.markUserImplicitlyOnline(channelId, raw.senderId);
    }

    const isViewingAtBottom =
      isActiveChannel &&
      this.isWindowVisibleAndFocused() &&
      !this.channelsScrolledUp.has(channelId);

    // Reconcile self-sent MessageEvent that arrives before SendMessageAck (FIFO match on active "sending" optimistic entry)
    // to eliminate single-frame duplicate message flashes.
    let matchedOptimisticClientId: string | null = null;
    if (isMine && !isEdit) {
      const timeline = prevState.timelines[channelId];
      if (timeline) {
        for (const cid of timeline.optimisticIds) {
          if (this.earlyConfirmedByClientId.has(cid)) continue;
          const opt = prevState.optimisticByClientId[cid];
          if (
            opt &&
            opt.optimisticStatus === "sending" &&
            opt.content === raw.content &&
            opt.attachments.length === raw.attachments.length
          ) {
            matchedOptimisticClientId = cid;
            this.earlyConfirmedByClientId.set(cid, raw.id);
            break;
          }
        }
      }
    }

    this.store.update(
      [
        CHAT_TOPICS.messages(channelId),
        CHAT_TOPICS.message(raw.id),
        CHAT_TOPICS.conversations,
        CHAT_TOPICS.channel(channelId),
      ],
      (s) => {
        const storedRaw: RawMessageRecord = matchedOptimisticClientId
          ? { ...raw, clientMsgId: matchedOptimisticClientId }
          : raw;
        const messagesById = { ...s.messagesById, [raw.id]: storedRaw };
        const prevTimeline = s.timelines[channelId] ?? createEmptyTimeline();
        const messageIds = mergeSortedMessageIds(prevTimeline.messageIds, [
          raw.id,
        ]);

        let optimisticByClientId = s.optimisticByClientId;
        let optimisticIds = prevTimeline.optimisticIds;
        if (
          matchedOptimisticClientId &&
          optimisticByClientId[matchedOptimisticClientId]
        ) {
          optimisticByClientId = { ...optimisticByClientId };
          delete optimisticByClientId[matchedOptimisticClientId];
          optimisticIds = optimisticIds.filter(
            (id) => id !== matchedOptimisticClientId,
          );
        }

        let conversationsById = s.conversationsById;
        let sortedConversationIds = s.sortedConversationIds;
        const conv = conversationsById[channelId];
        if (conv) {
          const isNewerOrSameTail =
            !conv.lastMessage ||
            compareSnowflakeAsc(raw.id, conv.lastMessage.messageId) >= 0;
          const isStrictlyNewerThanTail =
            !conv.lastMessage ||
            compareSnowflakeAsc(raw.id, conv.lastMessage.messageId) > 0;
          const isAfterMyRead =
            !conv.lastReadMessageId ||
            compareSnowflakeAsc(raw.id, conv.lastReadMessageId) > 0;
          const shouldIncrementUnread =
            !isEdit &&
            !isMine &&
            !isViewingAtBottom &&
            isStrictlyNewerThanTail &&
            isAfterMyRead;

          let nextUnread = conv.unreadCount;
          if (shouldIncrementUnread) {
            const cap = s.config?.unreadCountCap;
            nextUnread =
              cap !== undefined
                ? Math.min(conv.unreadCount + 1, cap + 1)
                : conv.unreadCount + 1;
          }

          conversationsById = {
            ...conversationsById,
            [channelId]: {
              ...conv,
              ...(isNewerOrSameTail
                ? {
                    lastMessage: buildPreviewFromMessage(
                      raw,
                      s.usersById[raw.senderId] ?? null,
                    ),
                    lastMessageSource: "live" as const,
                  }
                : {}),
              unreadCount: nextUnread,
              hasUnread: shouldIncrementUnread ? true : conv.hasUnread,
              localReadWatermarkId: shouldIncrementUnread
                ? null
                : conv.localReadWatermarkId,
            },
          };
          sortedConversationIds =
            sortConversationIdsByActivity(conversationsById);
        }

        return {
          ...s,
          messagesById,
          optimisticByClientId,
          conversationsById,
          sortedConversationIds,
          timelines: {
            ...s.timelines,
            [channelId]: {
              ...prevTimeline,
              messageIds,
              optimisticIds,
            },
          },
        };
      },
    );

    if (!isEdit) {
      this.reconcileAutoLeases();
    }

    const state = this.store.getState();
    const enriched = selectEnrichedMessage(state, raw, this.platform.now());

    // Resolve uncached reply parent on live MessageEvent (MessagesPage/SyncChannel include 1-hop parents,
    // but live broadcasts omit referenced_messages).
    if (raw.replyToId && !state.messagesById[raw.replyToId]) {
      this.scheduleReplyParentFetch(channelId, raw.replyToId);
    }

    if (isEdit) {
      this.emit("message:updated", { message: enriched, channelId });
    } else {
      // Avoid duplicate "message:received" emission for an optimistic send reconciled in-flight.
      if (!matchedOptimisticClientId) {
        this.emit("message:received", {
          message: enriched,
          channelId,
          isActiveChannel,
        });
      }
      if (!isMine && this.behavior.autoMarkDelivered) {
        void this.markChannelReceived(channelId, raw.id).catch(() => {});
      }
      if (!state.conversationsById[channelId]) {
        void this.fetchChannel(channelId).catch(() => {});
      }
    }
  }

  private applyMessageDeleted(
    channelId: string,
    messageId: string,
    deletedAt: number,
  ): void {
    this.store.update(
      [
        CHAT_TOPICS.messages(channelId),
        CHAT_TOPICS.message(messageId),
        CHAT_TOPICS.reactions(messageId),
        CHAT_TOPICS.conversations,
        CHAT_TOPICS.channel(channelId),
      ],
      (s) => {
        const cur = s.messagesById[messageId];
        const messagesById = cur
          ? {
              ...s.messagesById,
              [messageId]: {
                ...cur,
                content: "",
                attachments: [],
                deletedAt,
              },
            }
          : s.messagesById;

        const reactionsByMessage = { ...s.reactionsByMessage };
        delete reactionsByMessage[messageId];

        let conversationsById = s.conversationsById;
        const conv = conversationsById[channelId];
        if (conv?.lastMessage && conv.lastMessage.messageId === messageId) {
          conversationsById = {
            ...conversationsById,
            [channelId]: {
              ...conv,
              lastMessage: {
                ...conv.lastMessage,
                previewText: "",
                isDeleted: true,
                attachmentCount: 0,
              },
            },
          };
        }

        return { ...s, messagesById, reactionsByMessage, conversationsById };
      },
    );

    this.emit("message:deleted", { channelId, messageId, deletedAt });
  }

  private applyReactionDelta(
    channelId: string,
    messageId: string,
    userId: string,
    emoji: string | null,
  ): void {
    this.store.update(
      [
        CHAT_TOPICS.messages(channelId),
        CHAT_TOPICS.message(messageId),
        CHAT_TOPICS.reactions(messageId),
      ],
      (s) => {
        const prev = s.reactionsByMessage[messageId] ?? {};
        const next = { ...prev };
        if (emoji) {
          next[userId] = emoji;
        } else {
          delete next[userId];
        }
        return {
          ...s,
          reactionsByMessage: {
            ...s.reactionsByMessage,
            [messageId]: next,
          },
        };
      },
    );
  }

  private isWindowVisibleAndFocused(): boolean {
    if (this.platform.getVisibilityState() !== "visible") return false;
    if (
      typeof document !== "undefined" &&
      typeof document.hasFocus === "function"
    ) {
      return document.hasFocus();
    }
    return true;
  }

  private markUserImplicitlyOnline(channelId: string, userId: string): void {
    const cur = this.store.getState();
    const prevPresence = cur.presenceByChannel[channelId];
    const alreadyOnline = prevPresence?.knownOnline[userId] === true;
    const conv = cur.conversationsById[channelId];
    const needsDmFlag =
      conv?.otherUser?.userId === userId && !conv.otherUser.isOnline;
    if (alreadyOnline && !needsDmFlag) return;

    const topics = [CHAT_TOPICS.presence(channelId)];
    if (needsDmFlag) {
      topics.push(CHAT_TOPICS.channel(channelId), CHAT_TOPICS.conversations);
    }

    this.store.update(topics, (s) => {
      const prev = s.presenceByChannel[channelId] ?? {
        onlineCount: 0,
        knownOnline: {},
      };
      let conversationsById = s.conversationsById;
      const targetConv = conversationsById[channelId];
      if (
        targetConv?.otherUser?.userId === userId &&
        !targetConv.otherUser.isOnline
      ) {
        conversationsById = {
          ...conversationsById,
          [channelId]: {
            ...targetConv,
            otherUser: { ...targetConv.otherUser, isOnline: true },
          },
        };
      }
      return {
        ...s,
        conversationsById,
        presenceByChannel: {
          ...s.presenceByChannel,
          [channelId]: {
            onlineCount: prev.onlineCount > 0 ? prev.onlineCount : 1,
            knownOnline: { ...prev.knownOnline, [userId]: true },
          },
        },
      };
    });
  }

  private recordUserTyping(channelId: string, userId: string): void {
    this.markUserImplicitlyOnline(channelId, userId);
    const timeoutMs =
      this.store.getState().config?.typingTimeoutMillis ?? 3_000;
    const key = `${channelId}::${userId}`;
    const existingTimer = this.typingExpiryTimers.get(key);
    const wasTyping = existingTimer !== undefined;
    if (existingTimer) clearTimeout(existingTimer);

    const expiresAt = this.platform.now() + timeoutMs;
    this.store.update([CHAT_TOPICS.typing(channelId)], (s) => ({
      ...s,
      typingByChannel: {
        ...s.typingByChannel,
        [channelId]: {
          ...(s.typingByChannel[channelId] ?? {}),
          [userId]: expiresAt,
        },
      },
    }));

    if (!wasTyping) {
      this.emit("typing:change", { channelId, userId, isTyping: true });
    }

    const timer = setTimeout(() => {
      this.typingExpiryTimers.delete(key);
      this.clearUserTyping(channelId, userId);
    }, timeoutMs);
    this.typingExpiryTimers.set(key, timer);
  }

  private clearUserTyping(channelId: string, userId: string): void {
    const key = `${channelId}::${userId}`;
    const timer = this.typingExpiryTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.typingExpiryTimers.delete(key);
    }

    const currentMap = this.store.getState().typingByChannel[channelId];
    if (!currentMap || !(userId in currentMap)) return;

    this.store.update([CHAT_TOPICS.typing(channelId)], (s) => {
      const prev = s.typingByChannel[channelId];
      if (!prev || !(userId in prev)) return s;
      const next = { ...prev };
      delete next[userId];
      return {
        ...s,
        typingByChannel: {
          ...s.typingByChannel,
          [channelId]: next,
        },
      };
    });
    this.emit("typing:change", { channelId, userId, isTyping: false });
  }

  private applyReceiptEvent(
    kind: "read" | "delivered",
    channelId: string,
    userId: string,
    messageId: string,
  ): void {
    const currentUserId = this.store.getState().currentUserId;
    const isMe = currentUserId !== null && userId === currentUserId;

    this.store.update(
      [
        CHAT_TOPICS.watermarks(channelId),
        CHAT_TOPICS.messages(channelId),
        CHAT_TOPICS.conversations,
        CHAT_TOPICS.channel(channelId),
      ],
      (s) => {
        const prevWm = s.watermarksByChannel[channelId] ?? {
          myReadMessageId: null,
          myReceivedMessageId: null,
          peerReadByUser: {},
          peerReceivedByUser: {},
        };

        const nextWm = {
          ...prevWm,
          peerReadByUser: { ...prevWm.peerReadByUser },
          peerReceivedByUser: { ...prevWm.peerReceivedByUser },
        };

        let conversationsById = s.conversationsById;
        const conv = conversationsById[channelId];

        if (isMe) {
          if (kind === "read") {
            nextWm.myReadMessageId =
              maxSnowflake(prevWm.myReadMessageId, messageId) ?? messageId;
            if (conv) {
              const caughtUp =
                !conv.lastMessage ||
                compareSnowflakeAsc(
                  nextWm.myReadMessageId,
                  conv.lastMessage.messageId,
                ) >= 0;
              conversationsById = {
                ...conversationsById,
                [channelId]: {
                  ...conv,
                  lastReadMessageId: nextWm.myReadMessageId,
                  ...(caughtUp
                    ? {
                        unreadCount: 0,
                        hasUnread: false,
                        localReadWatermarkId: null,
                      }
                    : {}),
                },
              };
            }
          } else {
            nextWm.myReceivedMessageId =
              maxSnowflake(prevWm.myReceivedMessageId, messageId) ?? messageId;
            if (conv) {
              conversationsById = {
                ...conversationsById,
                [channelId]: {
                  ...conv,
                  lastReceivedMessageId: nextWm.myReceivedMessageId,
                },
              };
            }
          }
        } else {
          if (kind === "read") {
            nextWm.peerReadByUser[userId] =
              maxSnowflake(prevWm.peerReadByUser[userId], messageId) ??
              messageId;
            if (conv?.otherUser?.userId === userId) {
              conversationsById = {
                ...conversationsById,
                [channelId]: {
                  ...conv,
                  otherUser: {
                    ...conv.otherUser,
                    lastReadMessageId: nextWm.peerReadByUser[userId]!,
                  },
                },
              };
            }
          } else {
            nextWm.peerReceivedByUser[userId] =
              maxSnowflake(prevWm.peerReceivedByUser[userId], messageId) ??
              messageId;
            if (conv?.otherUser?.userId === userId) {
              conversationsById = {
                ...conversationsById,
                [channelId]: {
                  ...conv,
                  otherUser: {
                    ...conv.otherUser,
                    lastReceivedMessageId: nextWm.peerReceivedByUser[userId]!,
                  },
                },
              };
            }
          }
        }

        return {
          ...s,
          conversationsById,
          watermarksByChannel: {
            ...s.watermarksByChannel,
            [channelId]: nextWm,
          },
        };
      },
    );
  }

  private applyUserProfileUpdate(
    userId: string,
    displayName: string | null,
    avatarUrl: string | null,
  ): void {
    this.store.update(
      [CHAT_TOPICS.currentUser, CHAT_TOPICS.conversations],
      (s) => {
        const usersById = {
          ...s.usersById,
          [userId]: { userId, displayName, avatarUrl },
        };
        const currentUser =
          s.currentUser && s.currentUser.userId === userId
            ? { ...s.currentUser, displayName, avatarUrl }
            : s.currentUser;

        let conversationsChanged = false;
        const conversationsById = { ...s.conversationsById };
        for (const [cid, conv] of Object.entries(conversationsById)) {
          if (conv.otherUser && conv.otherUser.userId === userId) {
            const updated = {
              ...conv,
              otherUser: { ...conv.otherUser, displayName, avatarUrl },
            };
            updated.displayTitle = computeConversationDisplayTitle(updated);
            conversationsById[cid] = updated;
            conversationsChanged = true;
          }
        }

        return {
          ...s,
          usersById,
          currentUser,
          conversationsById: conversationsChanged
            ? conversationsById
            : s.conversationsById,
        };
      },
    );
  }

  private upsertConversations(
    incoming: readonly Conversation[],
    inboxOpts?: {
      updateInboxCursor?: boolean;
      nextCursor: string | null;
      isLoading: boolean;
    },
  ): void {
    const topics = [
      CHAT_TOPICS.conversations,
      ...incoming.flatMap((c) => {
        const list: string[] = [CHAT_TOPICS.channel(c.channelId)];
        if (c.otherUser) {
          list.push(
            CHAT_TOPICS.presence(c.channelId),
            CHAT_TOPICS.watermarks(c.channelId),
          );
        }
        return list;
      }),
    ];

    this.store.update(topics, (s) => {
      const conversationsById = { ...s.conversationsById };
      const usersById = { ...s.usersById };
      const presenceByChannel = { ...s.presenceByChannel };
      const watermarksByChannel = { ...s.watermarksByChannel };

      for (const conv of incoming) {
        conversationsById[conv.channelId] = mergeConversation(
          conversationsById[conv.channelId],
          conv,
        );
        if (conv.otherUser) {
          const peer = conv.otherUser;
          usersById[peer.userId] = {
            userId: peer.userId,
            displayName: peer.displayName,
            avatarUrl: peer.avatarUrl,
          };

          const prevPresence = presenceByChannel[conv.channelId] ?? {
            onlineCount: 0,
            knownOnline: {},
          };
          if (!(peer.userId in prevPresence.knownOnline)) {
            presenceByChannel[conv.channelId] = {
              onlineCount:
                prevPresence.onlineCount > 0
                  ? prevPresence.onlineCount
                  : peer.isOnline
                    ? 1
                    : 0,
              knownOnline: {
                ...prevPresence.knownOnline,
                [peer.userId]: peer.isOnline,
              },
            };
          }

          if (peer.lastReadMessageId || peer.lastReceivedMessageId) {
            const prevWm = watermarksByChannel[conv.channelId] ?? {
              myReadMessageId: null,
              myReceivedMessageId: null,
              peerReadByUser: {},
              peerReceivedByUser: {},
            };
            const peerReadByUser = { ...prevWm.peerReadByUser };
            const peerReceivedByUser = { ...prevWm.peerReceivedByUser };
            if (peer.lastReadMessageId) {
              peerReadByUser[peer.userId] =
                maxSnowflake(
                  peerReadByUser[peer.userId],
                  peer.lastReadMessageId,
                ) ?? peer.lastReadMessageId;
            }
            if (peer.lastReceivedMessageId) {
              peerReceivedByUser[peer.userId] =
                maxSnowflake(
                  peerReceivedByUser[peer.userId],
                  peer.lastReceivedMessageId,
                ) ?? peer.lastReceivedMessageId;
            }
            watermarksByChannel[conv.channelId] = {
              ...prevWm,
              peerReadByUser,
              peerReceivedByUser,
            };
          }
        }
        if (conv.lastMessage?.sender) {
          usersById[conv.lastMessage.sender.userId] = conv.lastMessage.sender;
        }
      }

      return {
        ...s,
        usersById,
        conversationsById,
        presenceByChannel,
        watermarksByChannel,
        sortedConversationIds: sortConversationIdsByActivity(conversationsById),
        inbox: inboxOpts
          ? {
              ...s.inbox,
              nextCursor: inboxOpts.updateInboxCursor
                ? inboxOpts.nextCursor
                : s.inbox.nextCursor,
              isLoading: inboxOpts.isLoading,
              initialized: true,
              attempted: true,
              error: null,
            }
          : s.inbox,
      };
    });
  }

  private removeChannelLocally(channelId: string): void {
    const auto = this.autoLeases.get(channelId);
    if (auto) {
      auto.release();
      this.autoLeases.delete(channelId);
    }
    this.subscriptions.forgetChannel(channelId);
    this.syncTracker.clearChannel(channelId);
    this.channelsScrolledUp.delete(channelId);
    this.dispatchedReadByChannel.delete(channelId);

    // Clean up orphaned optimistic/failed entries & local preview blobs for this channel.
    const currentOpt = this.store.getState().optimisticByClientId;
    const removedClientIds: string[] = [];
    for (const [cid, rec] of Object.entries(currentOpt)) {
      if (rec.channelId === channelId) {
        removedClientIds.push(cid);
        this.failedOptimisticInputs.delete(cid);
        this.earlyConfirmedByClientId.delete(cid);
        for (const att of rec.attachments) {
          if (att.objectKey.startsWith("local:")) {
            this.blobs.evict(att.objectKey);
          }
        }
      }
    }

    this.store.update(
      [
        CHAT_TOPICS.conversations,
        CHAT_TOPICS.channel(channelId),
        CHAT_TOPICS.messages(channelId),
      ],
      (s) => {
        const conversationsById = { ...s.conversationsById };
        delete conversationsById[channelId];

        const removedTimeline = s.timelines[channelId];
        const timelines = { ...s.timelines };
        delete timelines[channelId];

        // Prune orphaned messages, optimistic messages & reactions belonging to the removed channel.
        const messagesById = { ...s.messagesById };
        const optimisticByClientId = { ...s.optimisticByClientId };
        const reactionsByMessage = { ...s.reactionsByMessage };
        if (removedTimeline) {
          for (const mid of removedTimeline.messageIds) {
            delete messagesById[mid];
            delete reactionsByMessage[mid];
          }
          for (const cid of removedTimeline.optimisticIds) {
            delete optimisticByClientId[cid];
          }
        }
        for (const cid of removedClientIds) {
          delete optimisticByClientId[cid];
        }
        for (const [mid, rec] of Object.entries(messagesById)) {
          if (rec.channelId === channelId) {
            delete messagesById[mid];
            delete reactionsByMessage[mid];
          }
        }

        const presenceByChannel = { ...s.presenceByChannel };
        delete presenceByChannel[channelId];
        const typingByChannel = { ...s.typingByChannel };
        delete typingByChannel[channelId];
        const membersByChannel = { ...s.membersByChannel };
        delete membersByChannel[channelId];
        const watermarksByChannel = { ...s.watermarksByChannel };
        delete watermarksByChannel[channelId];
        return {
          ...s,
          conversationsById,
          sortedConversationIds:
            sortConversationIdsByActivity(conversationsById),
          timelines,
          messagesById,
          optimisticByClientId,
          reactionsByMessage,
          presenceByChannel,
          typingByChannel,
          membersByChannel,
          watermarksByChannel,
        };
      },
    );
  }

  private updateLocalMute(channelId: string, mutedUntil: number | null): void {
    this.store.update(
      [CHAT_TOPICS.conversations, CHAT_TOPICS.channel(channelId)],
      (s) => {
        const conv = s.conversationsById[channelId];
        if (!conv) return s;
        return {
          ...s,
          conversationsById: {
            ...s.conversationsById,
            [channelId]: { ...conv, mutedUntil },
          },
        };
      },
    );
  }

  // Keeps top inbox/background subscriptions bounded to configured limits.
  private reconcileAutoLeases(): void {
    if (!this.behavior.autoJoinConversationsInBackground) return;
    const cap = this.behavior.maxBackgroundChannels;
    if (cap <= 0) return;

    const sorted = this.store.getState().sortedConversationIds;
    const liveLimit = Math.min(this.behavior.liveInboxChannels, cap);
    const desired = new Map<string, "inbox" | "background">();

    for (let i = 0; i < sorted.length && i < cap; i++) {
      const id = sorted[i]!;
      desired.set(id, i < liveLimit ? "inbox" : "background");
    }

    // Release auto-leases no longer in the top `cap`.
    for (const [id, entry] of this.autoLeases.entries()) {
      if (!desired.has(id)) {
        entry.release();
        this.autoLeases.delete(id);
      }
    }

    // Acquire or upgrade/downgrade tier in place (acquire new before releasing old so zero Leave churn).
    for (const [id, tier] of desired.entries()) {
      const existing = this.autoLeases.get(id);
      if (existing && existing.tier === tier) continue;
      const nextRelease = this.subscriptions.acquire(id, tier);
      existing?.release();
      this.autoLeases.set(id, { tier, release: nextRelease });
    }
  }

  private clearTabDowngradeTimer(): void {
    if (this.tabDowngradeTimer !== null) {
      clearTimeout(this.tabDowngradeTimer);
      this.tabDowngradeTimer = null;
    }
  }

  private emit<K extends keyof ChatDomainEventMap>(
    event: K,
    payload: ChatDomainEventMap[K],
  ): void {
    for (const listener of this.listeners[event]) {
      try {
        listener(payload);
      } catch (err) {
        this.logger.warn(`ChatClient listener error on '${event}'`, {
          error: String(err),
        });
      }
    }
  }
}

export function createChatClient(options: ChatClientOptions): ChatClient {
  return new ChatClient(options);
}
