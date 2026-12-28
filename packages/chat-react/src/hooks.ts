import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ChannelMember,
  ChatClientConfig,
  ChatMessage,
  ChatStatus,
  ChatUser,
  Conversation,
  ForwardMessageResult,
  GroupedReaction,
  LastMessageReceiptStatus,
  PushPlatform,
  SendMessageInput,
  SubscriptionMode,
  UnreadBadge,
  UserSummary,
} from "@chathouse/chat-core";
import {
  CHAT_TOPICS,
  computeLastMessageReceiptStatus,
  createEmptyTimeline,
  formatUnreadBadge,
  getChatClientStore,
  groupMessageReactions,
  selectEnrichedMessage,
  selectMessageReadBy,
  type ChannelMembersSlice,
  type ChannelPresenceSlice,
  type ChannelWatermarksSlice,
} from "@chathouse/chat-core/internal";

const EMPTY_TIMELINE = Object.freeze(createEmptyTimeline());
const EMPTY_PRESENCE: ChannelPresenceSlice = Object.freeze({
  onlineCount: 0,
  knownOnline: Object.freeze({}),
});
const EMPTY_MEMBERS: ChannelMembersSlice = Object.freeze({
  members: [],
  totalMembers: 0,
  nextCursor: null,
  isLoading: false,
  initialized: false,
  attempted: false,
  error: null,
});
const EMPTY_WATERMARKS: ChannelWatermarksSlice = Object.freeze({
  myReadMessageId: null,
  myReceivedMessageId: null,
  peerReadByUser: Object.freeze({}),
  peerReceivedByUser: Object.freeze({}),
});
import {
  ChatHouseError,
  type AttachmentInput,
  type ChatChannelMetadata,
  type ChatUserMetadata,
  type CompletedUploadBatch,
  type UploadProgress,
} from "@chathouse/shared";
import { shallowEqual } from "@chathouse/shared/internal";
import { useChatClient } from "./context";
import { useTopicSelector } from "./use-selector";

// ---------------------------------------------------------------------------
// Connection, Config & Current User
// ---------------------------------------------------------------------------

export interface UseChatStatusResult {
  status: ChatStatus;
  isConnected: boolean;
  isReconnecting: boolean;
  isTerminalDisconnect: boolean;
  latencyMs: number | null;
  error: ChatHouseError | null;
  connect: () => Promise<void>;
  disconnect: () => void;
  reconnect: () => Promise<void>;
}

export function useChatStatus(): UseChatStatusResult {
  const client = useChatClient();
  const conn = useTopicSelector(
    getChatClientStore(client),
    [CHAT_TOPICS.connection],
    (s) => s.connection,
  );

  const connect = useCallback(() => client.connect(), [client]);
  const disconnect = useCallback(() => client.disconnect(), [client]);
  const reconnect = useCallback(() => client.reconnect(), [client]);

  return {
    status: conn.status,
    isConnected: conn.status === "connected",
    isReconnecting: conn.status === "reconnecting",
    isTerminalDisconnect:
      conn.status === "displaced" || conn.status === "disconnected_by_server",
    latencyMs: conn.latencyMs,
    error: conn.error,
    connect,
    disconnect,
    reconnect,
  };
}

export function useChatConfig(): ChatClientConfig | null {
  const client = useChatClient();
  return useTopicSelector(
    getChatClientStore(client),
    [CHAT_TOPICS.config],
    (s) => s.config,
    Object.is,
  );
}

export interface UseCurrentUserResult {
  user: ChatUser | null;
  userId: string | null;
  refresh: () => Promise<ChatUser>;
  updateProfile: (input: {
    displayName?: string | null;
    avatarUrl?: string | null;
  }) => Promise<ChatUser>;
  updateMetadata: (input: {
    set?: ChatUserMetadata;
    delete?: string[];
  }) => Promise<ChatUserMetadata>;
}

export function useCurrentUser(): UseCurrentUserResult {
  const client = useChatClient();
  const slice = useTopicSelector(
    getChatClientStore(client),
    [CHAT_TOPICS.currentUser],
    (s) => ({
      user: s.currentUser,
      userId: s.currentUserId,
    }),
  );

  const refresh = useCallback(() => client.loadCurrentUser(), [client]);
  const updateProfile = useCallback(
    (input: { displayName?: string | null; avatarUrl?: string | null }) =>
      client.updateProfile(input),
    [client],
  );
  const updateMetadata = useCallback(
    (input: { set?: ChatUserMetadata; delete?: string[] }) =>
      client.updateUserMetadata(input),
    [client],
  );

  return {
    user: slice.user,
    userId: slice.userId,
    refresh,
    updateProfile,
    updateMetadata,
  };
}

// ---------------------------------------------------------------------------
// Inbox / Conversations
// ---------------------------------------------------------------------------

export interface UseConversationsOptions {
  /** Automatically fetch initial conversations once connected (default `true`). */
  autoLoad?: boolean;
  /** Sequentially load all conversations so large inboxes sort globally (default `false`). */
  hydrateAll?: boolean;
  /** Number of conversations to load per page (default `100`, max `100`). */
  pageSize?: number;
}

export interface UseConversationsResult {
  conversations: Conversation[];
  totalUnreadChannels: number;
  hasMore: boolean;
  isLoading: boolean;
  isHydratingAll: boolean;
  initialized: boolean;
  error: ChatHouseError | null;
  loadMore: () => Promise<void>;
  refresh: () => Promise<void>;
  hydrateAll: () => Promise<Conversation[]>;
  createDm: (
    recipientUserId: string,
    metadata?: ChatChannelMetadata,
  ) => Promise<{ channelId: string; recipientUserId: string; isNew: boolean }>;
  createGroup: (input: {
    name: string;
    participantUserIds: string[];
    metadata?: ChatChannelMetadata;
  }) => Promise<{
    channelId: string;
    name: string;
    isPublic: boolean;
    participantCount: number;
  }>;
  createSelf: (
    metadata?: ChatChannelMetadata,
  ) => Promise<{ channelId: string; isNew: boolean }>;
  formatBadge: (conversation: Conversation) => UnreadBadge;
  getReceiptStatus: (conversation: Conversation) => LastMessageReceiptStatus;
}

export function useConversations(
  options?: UseConversationsOptions,
): UseConversationsResult {
  const client = useChatClient();
  const autoLoad = options?.autoLoad ?? true;
  const hydrateAllOpt = options?.hydrateAll ?? false;
  const pageSize = options?.pageSize ?? 100;

  const status = useTopicSelector(
    getChatClientStore(client),
    [CHAT_TOPICS.connection],
    (s) => s.connection.status,
    Object.is,
  );

  const slice = useTopicSelector(
    getChatClientStore(client),
    [CHAT_TOPICS.conversations, CHAT_TOPICS.config, CHAT_TOPICS.currentUser],
    (s) => ({
      conversationsById: s.conversationsById,
      sortedIds: s.sortedConversationIds,
      inbox: s.inbox,
      // Keep `null` until `/v1/config` resolves so formatUnreadBadge renders a dot rather than guessing cap=99.
      unreadCap: s.config ? s.config.unreadCountCap : null,
      currentUserId: s.currentUserId,
      watermarksByChannel: s.watermarksByChannel,
    }),
  );

  useEffect(() => {
    if (!autoLoad || status !== "connected") return;
    if (
      slice.inbox.attempted ||
      slice.inbox.initialized ||
      slice.inbox.isLoading ||
      slice.inbox.isHydratingAll
    ) {
      return;
    }
    if (hydrateAllOpt) {
      void client
        .fetchAllConversations(Math.min(100, Math.max(pageSize, 50)))
        .catch(() => {});
    } else {
      void client.fetchConversations({ limit: pageSize }).catch(() => {});
    }
  }, [
    autoLoad,
    hydrateAllOpt,
    pageSize,
    status,
    slice.inbox.attempted,
    slice.inbox.initialized,
    slice.inbox.isLoading,
    slice.inbox.isHydratingAll,
    client,
  ]);

  const conversations = useMemo(
    () =>
      slice.sortedIds
        .map((id) => slice.conversationsById[id])
        .filter((c): c is Conversation => c !== undefined),
    [slice.sortedIds, slice.conversationsById],
  );

  const totalUnreadChannels = useMemo(
    () => conversations.reduce((sum, c) => sum + (c.hasUnread ? 1 : 0), 0),
    [conversations],
  );

  const loadMore = useCallback(async () => {
    const cursor = getChatClientStore(client).getState().inbox.nextCursor;
    if (!cursor) return;
    await client.fetchConversations({ limit: pageSize, beforeCursor: cursor });
  }, [client, pageSize]);

  const refresh = useCallback(async () => {
    await client.fetchConversations({ limit: pageSize });
  }, [client, pageSize]);

  const hydrateAll = useCallback(
    () => client.fetchAllConversations(100),
    [client],
  );

  const createDm = useCallback(
    (recipientUserId: string, metadata?: ChatChannelMetadata) =>
      client.createDm(recipientUserId, metadata),
    [client],
  );

  const createGroup = useCallback(
    (input: {
      name: string;
      participantUserIds: string[];
      metadata?: ChatChannelMetadata;
    }) => client.createGroup(input),
    [client],
  );

  const createSelf = useCallback(
    (metadata?: ChatChannelMetadata) => client.createSelf(metadata),
    [client],
  );

  const formatBadge = useCallback(
    (conv: Conversation) =>
      formatUnreadBadge(conv.unreadCount, conv.hasUnread, slice.unreadCap),
    [slice.unreadCap],
  );

  const getReceiptStatus = useCallback(
    (conv: Conversation) =>
      computeLastMessageReceiptStatus(
        conv,
        slice.currentUserId,
        slice.watermarksByChannel[conv.channelId],
      ),
    [slice.currentUserId, slice.watermarksByChannel],
  );

  return {
    conversations,
    totalUnreadChannels,
    hasMore: slice.inbox.nextCursor !== null,
    isLoading: slice.inbox.isLoading,
    isHydratingAll: slice.inbox.isHydratingAll,
    initialized: slice.inbox.initialized,
    error: slice.inbox.error,
    loadMore,
    refresh,
    hydrateAll,
    createDm,
    createGroup,
    createSelf,
    formatBadge,
    getReceiptStatus,
  };
}

// ---------------------------------------------------------------------------
// Single Channel Subscription & Lifecycle
// ---------------------------------------------------------------------------

export interface UseChannelOptions {
  /** Subscription mode while mounted (default `"active"`). */
  mode?: SubscriptionMode;
  /** Automatically fetch channel details if not yet loaded (default `true`). */
  autoFetch?: boolean;
}

export interface UseChannelResult {
  channel: Conversation | null;
  isMuted: boolean;
  mute: (
    until: Date | number | string | "forever",
  ) => Promise<{ channelId: string; mutedUntil: number | null }>;
  unmute: () => Promise<{ channelId: string; mutedUntil: null }>;
  updateMetadata: (patch: {
    set?: ChatChannelMetadata;
    delete?: string[];
  }) => Promise<ChatChannelMetadata>;
  leave: () => Promise<void>;
  deleteChannel: () => Promise<void>;
  refresh: () => Promise<Conversation | null>;
}

export function useChannel(
  channelId: string | null | undefined,
  options?: UseChannelOptions,
): UseChannelResult {
  const client = useChatClient();
  const mode = options?.mode ?? "active";
  const autoFetch = options?.autoFetch ?? true;
  const modeKey = typeof mode === "string" ? mode : JSON.stringify(mode);

  const status = useTopicSelector(
    getChatClientStore(client),
    [CHAT_TOPICS.connection],
    (s) => s.connection.status,
    Object.is,
  );

  const channel = useTopicSelector(
    getChatClientStore(client),
    channelId ? [CHAT_TOPICS.channel(channelId)] : [],
    (s) => (channelId ? (s.conversationsById[channelId] ?? null) : null),
    Object.is,
  );

  useEffect(() => {
    if (!channelId || mode === "manual") return;
    return client.subscribeChannel(channelId, mode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, channelId, modeKey]);

  useEffect(() => {
    if (!channelId || !autoFetch || status !== "connected" || channel !== null)
      return;
    void client.fetchChannel(channelId).catch(() => {});
  }, [client, channelId, autoFetch, status, channel]);

  const mute = useCallback(
    (until: Date | number | string | "forever") => {
      if (!channelId) return Promise.reject(new Error("No channelId provided"));
      return client.muteChannel(channelId, until);
    },
    [client, channelId],
  );

  const unmute = useCallback(() => {
    if (!channelId) return Promise.reject(new Error("No channelId provided"));
    return client.unmuteChannel(channelId);
  }, [client, channelId]);

  const updateMetadata = useCallback(
    (patch: { set?: ChatChannelMetadata; delete?: string[] }) => {
      if (!channelId) return Promise.reject(new Error("No channelId provided"));
      return client.updateChannelMetadata(channelId, patch);
    },
    [client, channelId],
  );

  const leave = useCallback(() => {
    if (!channelId) return Promise.reject(new Error("No channelId provided"));
    return client.leaveGroup(channelId);
  }, [client, channelId]);

  const deleteChannel = useCallback(() => {
    if (!channelId) return Promise.reject(new Error("No channelId provided"));
    return client.deleteChannel(channelId);
  }, [client, channelId]);

  const refresh = useCallback(() => {
    if (!channelId) return Promise.resolve(null);
    return client.fetchChannel(channelId);
  }, [client, channelId]);

  const isMuted =
    channel?.mutedUntil !== null &&
    channel?.mutedUntil !== undefined &&
    channel.mutedUntil > Date.now();

  return {
    channel,
    isMuted,
    mute,
    unmute,
    updateMetadata,
    leave,
    deleteChannel,
    refresh,
  };
}

// ---------------------------------------------------------------------------
// Messages & Actions
// ---------------------------------------------------------------------------

export interface UseMessagesOptions {
  pageSize?: number;
  autoLoad?: boolean;
  /** Automatic subscription lease while viewing messages (default `"active"`, pass `"manual"` to manage externally). */
  subscribe?: SubscriptionMode;
}

export interface UseMessagesResult {
  messages: ChatMessage[];
  /** Latest confirmed message ID in this channel (excludes unsent optimistic messages). */
  latestConfirmedMessageId: string | null;
  hasOlder: boolean;
  hasNewer: boolean;
  isLoading: boolean;
  isLoadingOlder: boolean;
  isLoadingNewer: boolean;
  isSyncing: boolean;
  initialized: boolean;
  error: ChatHouseError | null;
  loadOlder: () => Promise<void>;
  loadNewer: () => Promise<void>;
  refresh: () => Promise<void>;
  sync: () => Promise<{ reset: boolean; deltaCount: number }>;
  retryMessage: (clientMsgId: string) => Promise<ChatMessage>;
  discardFailedMessage: (clientMsgId: string) => void;
}

export function useMessages(
  channelId: string | null | undefined,
  options?: UseMessagesOptions,
): UseMessagesResult {
  const client = useChatClient();
  const pageSize = options?.pageSize ?? 50;
  const autoLoad = options?.autoLoad ?? true;
  const subscribeMode = options?.subscribe ?? "active";
  const subscribeKey =
    typeof subscribeMode === "string"
      ? subscribeMode
      : JSON.stringify(subscribeMode);

  const status = useTopicSelector(
    getChatClientStore(client),
    [CHAT_TOPICS.connection],
    (s) => s.connection.status,
    Object.is,
  );

  useEffect(() => {
    if (!channelId || subscribeMode === "manual") return;
    return client.subscribeChannel(channelId, subscribeMode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, channelId, subscribeKey]);

  const slice = useTopicSelector(
    getChatClientStore(client),
    channelId
      ? [
          CHAT_TOPICS.messages(channelId),
          CHAT_TOPICS.watermarks(channelId),
          CHAT_TOPICS.config,
          CHAT_TOPICS.currentUser,
        ]
      : [],
    (s) => {
      if (!channelId) {
        return {
          timeline: EMPTY_TIMELINE,
          stateRef: s,
        };
      }
      return {
        timeline: s.timelines[channelId] ?? EMPTY_TIMELINE,
        stateRef: s,
      };
    },
    (a, b) => a.timeline === b.timeline && a.stateRef === b.stateRef,
  );

  useEffect(() => {
    if (!channelId || !autoLoad || status !== "connected") return;
    if (
      slice.timeline.attempted ||
      slice.timeline.initialized ||
      slice.timeline.isLoading
    )
      return;
    void client.fetchMessages(channelId, { limit: pageSize }).catch(() => {});
  }, [
    client,
    channelId,
    autoLoad,
    pageSize,
    status,
    slice.timeline.attempted,
    slice.timeline.initialized,
    slice.timeline.isLoading,
  ]);

  const messages = useMemo(() => {
    if (!channelId) return [];
    const s = slice.stateRef;
    const now = Date.now();
    const out: ChatMessage[] = [];
    for (const id of slice.timeline.messageIds) {
      const raw = s.messagesById[id];
      if (raw) out.push(selectEnrichedMessage(s, raw, now));
    }
    for (const cid of slice.timeline.optimisticIds) {
      const raw = s.optimisticByClientId[cid];
      if (raw) out.push(selectEnrichedMessage(s, raw, now));
    }
    return out;
  }, [channelId, slice.stateRef, slice.timeline]);

  const loadOlder = useCallback(async () => {
    if (!channelId) return;
    const tl = getChatClientStore(client).getState().timelines[channelId];
    if (!tl || !tl.olderCursor || tl.isLoadingOlder) return;
    await client.fetchMessages(channelId, {
      limit: pageSize,
      beforeCursor: tl.olderCursor,
    });
  }, [client, channelId, pageSize]);

  const loadNewer = useCallback(async () => {
    if (!channelId) return;
    const tl = getChatClientStore(client).getState().timelines[channelId];
    if (!tl || !tl.newerCursor || tl.isLoadingNewer) return;
    await client.fetchMessages(channelId, {
      limit: pageSize,
      afterCursor: tl.newerCursor,
    });
  }, [client, channelId, pageSize]);

  const refresh = useCallback(async () => {
    if (!channelId) return;
    await client.fetchMessages(channelId, { limit: pageSize });
  }, [client, channelId, pageSize]);

  const sync = useCallback(async () => {
    if (!channelId) return { reset: false, deltaCount: 0 };
    return client.syncChannel(channelId);
  }, [client, channelId]);

  const retryMessage = useCallback(
    (clientMsgId: string) => {
      if (!channelId) return Promise.reject(new Error("No channelId provided"));
      return client.retryMessage(channelId, clientMsgId);
    },
    [client, channelId],
  );

  const discardFailedMessage = useCallback(
    (clientMsgId: string) => {
      if (!channelId) return;
      client.discardFailedMessage(channelId, clientMsgId);
    },
    [client, channelId],
  );

  const latestConfirmedMessageId =
    slice.timeline.messageIds.length > 0
      ? (slice.timeline.messageIds[slice.timeline.messageIds.length - 1] ??
        null)
      : null;

  return {
    messages,
    latestConfirmedMessageId,
    hasOlder: slice.timeline.hasOlder,
    hasNewer: slice.timeline.hasNewer,
    isLoading: slice.timeline.isLoading,
    isLoadingOlder: slice.timeline.isLoadingOlder,
    isLoadingNewer: slice.timeline.isLoadingNewer,
    isSyncing: slice.timeline.isSyncing,
    initialized: slice.timeline.initialized,
    error: slice.timeline.error,
    loadOlder,
    loadNewer,
    refresh,
    sync,
    retryMessage,
    discardFailedMessage,
  };
}

export interface UseMessageActionsResult {
  send: (input: SendMessageInput) => Promise<ChatMessage>;
  edit: (messageId: string, newContent: string) => Promise<void>;
  remove: (messageId: string) => Promise<void>;
  forward: (
    sourceMessageId: string,
    targetChannelIds: readonly string[],
  ) => Promise<ForwardMessageResult[]>;
  retry: (clientMsgId: string) => Promise<ChatMessage>;
  discard: (clientMsgId: string) => void;
}

export function useMessageActions(
  channelId: string | null | undefined,
): UseMessageActionsResult {
  const client = useChatClient();

  const send = useCallback(
    (input: SendMessageInput) => {
      if (!channelId) return Promise.reject(new Error("No channelId provided"));
      return client.sendMessage(channelId, input);
    },
    [client, channelId],
  );

  const edit = useCallback(
    (messageId: string, newContent: string) => {
      if (!channelId) return Promise.reject(new Error("No channelId provided"));
      return client.editMessage(channelId, messageId, newContent);
    },
    [client, channelId],
  );

  const remove = useCallback(
    (messageId: string) => {
      if (!channelId) return Promise.reject(new Error("No channelId provided"));
      return client.deleteMessage(channelId, messageId);
    },
    [client, channelId],
  );

  const forward = useCallback(
    (sourceMessageId: string, targetChannelIds: readonly string[]) => {
      if (!channelId) return Promise.reject(new Error("No channelId provided"));
      return client.forwardMessage(
        channelId,
        sourceMessageId,
        targetChannelIds,
      );
    },
    [client, channelId],
  );

  const retry = useCallback(
    (clientMsgId: string) => {
      if (!channelId) return Promise.reject(new Error("No channelId provided"));
      return client.retryMessage(channelId, clientMsgId);
    },
    [client, channelId],
  );

  const discard = useCallback(
    (clientMsgId: string) => {
      if (!channelId) return;
      client.discardFailedMessage(channelId, clientMsgId);
    },
    [client, channelId],
  );

  return { send, edit, remove, forward, retry, discard };
}

// ---------------------------------------------------------------------------
// Reactions, Typing, Presence, Members & Read Receipts
// ---------------------------------------------------------------------------

export interface UseReactionsResult {
  reactions: GroupedReaction[];
  add: (emoji: string) => Promise<void>;
  remove: () => Promise<void>;
  toggle: (emoji: string) => Promise<void>;
}

export function useReactions(
  channelId: string | null | undefined,
  messageId: string | null | undefined,
): UseReactionsResult {
  const client = useChatClient();
  const slice = useTopicSelector(
    getChatClientStore(client),
    messageId
      ? [CHAT_TOPICS.reactions(messageId), CHAT_TOPICS.currentUser]
      : [],
    (s) => ({
      byUser: messageId ? s.reactionsByMessage[messageId] : undefined,
      currentUserId: s.currentUserId,
    }),
  );

  const reactions = useMemo(
    () => groupMessageReactions(slice.byUser, slice.currentUserId),
    [slice.byUser, slice.currentUserId],
  );

  const add = useCallback(
    (emoji: string) => {
      if (!channelId || !messageId)
        return Promise.reject(new Error("Missing channelId/messageId"));
      return client.addReaction(channelId, messageId, emoji);
    },
    [client, channelId, messageId],
  );

  const remove = useCallback(() => {
    if (!channelId || !messageId)
      return Promise.reject(new Error("Missing channelId/messageId"));
    return client.removeReaction(channelId, messageId);
  }, [client, channelId, messageId]);

  const toggle = useCallback(
    (emoji: string) => {
      if (!channelId || !messageId)
        return Promise.reject(new Error("Missing channelId/messageId"));
      return client.toggleReaction(channelId, messageId, emoji);
    },
    [client, channelId, messageId],
  );

  return { reactions, add, remove, toggle };
}

export interface UseTypingResult {
  typingUsers: UserSummary[];
  /** Human-readable typing label (e.g. `"Alice is typing..."`, `"Alice and Bob are typing..."`). */
  typingText: string | null;
  notifyTyping: () => void;
}

export function useTyping(
  channelId: string | null | undefined,
): UseTypingResult {
  const client = useChatClient();
  const slice = useTopicSelector(
    getChatClientStore(client),
    channelId ? [CHAT_TOPICS.typing(channelId)] : [],
    (s) => ({
      map: channelId ? s.typingByChannel[channelId] : undefined,
      usersById: s.usersById,
    }),
    (a, b) => shallowEqual(a.map, b.map),
  );

  const typingUsers = useMemo<UserSummary[]>(() => {
    if (!slice.map) return [];
    return Object.keys(slice.map).map((uid) => {
      const profile = slice.usersById[uid];
      return profile ?? { userId: uid, displayName: null, avatarUrl: null };
    });
  }, [slice.map, slice.usersById]);

  const typingText = useMemo(() => {
    if (typingUsers.length === 0) return null;
    const names = typingUsers.map((u) => u.displayName || u.userId);
    if (names.length === 1) return `${names[0]} is typing...`;
    if (names.length === 2) return `${names[0]} and ${names[1]} are typing...`;
    return `${names[0]}, ${names[1]}, and ${names.length - 2} other${names.length - 2 > 1 ? "s" : ""} are typing...`;
  }, [typingUsers]);

  const notifyTyping = useCallback(() => {
    if (!channelId) return;
    client.sendTyping(channelId);
  }, [client, channelId]);

  return { typingUsers, typingText, notifyTyping };
}

export interface UsePresenceResult {
  onlineCount: number;
  knownOnline: Record<string, boolean>;
  isUserOnline: (userId: string) => boolean;
  checkUser: (userId: string) => Promise<boolean>;
}

export function usePresence(
  channelId: string | null | undefined,
): UsePresenceResult {
  const client = useChatClient();
  const presence = useTopicSelector(
    getChatClientStore(client),
    channelId ? [CHAT_TOPICS.presence(channelId)] : [],
    (s) =>
      channelId
        ? (s.presenceByChannel[channelId] ?? EMPTY_PRESENCE)
        : EMPTY_PRESENCE,
    Object.is,
  );

  const isUserOnline = useCallback(
    (userId: string) => Boolean(presence.knownOnline[userId]),
    [presence.knownOnline],
  );

  const checkUser = useCallback(
    (userId: string) => {
      if (!channelId) return Promise.resolve(false);
      return client.checkPresence(channelId, userId);
    },
    [client, channelId],
  );

  return {
    onlineCount: presence.onlineCount,
    knownOnline: presence.knownOnline,
    isUserOnline,
    checkUser,
  };
}

export interface UseChannelMembersResult {
  members: ChannelMember[];
  totalMembers: number;
  hasMore: boolean;
  isLoading: boolean;
  initialized: boolean;
  error: ChatHouseError | null;
  loadMore: () => Promise<void>;
  refresh: () => Promise<void>;
}

export function useChannelMembers(
  channelId: string | null | undefined,
  options?: { autoLoad?: boolean; pageSize?: number },
): UseChannelMembersResult {
  const client = useChatClient();
  const autoLoad = options?.autoLoad ?? true;
  const pageSize = options?.pageSize ?? 50;

  const status = useTopicSelector(
    getChatClientStore(client),
    [CHAT_TOPICS.connection],
    (s) => s.connection.status,
    Object.is,
  );

  const slice = useTopicSelector(
    getChatClientStore(client),
    channelId ? [CHAT_TOPICS.members(channelId)] : [],
    (s) =>
      channelId
        ? (s.membersByChannel[channelId] ?? EMPTY_MEMBERS)
        : EMPTY_MEMBERS,
    Object.is,
  );

  useEffect(() => {
    if (!channelId || !autoLoad || status !== "connected") return;
    if (slice.attempted || slice.initialized || slice.isLoading) return;
    void client
      .fetchChannelMembers(channelId, { limit: pageSize })
      .catch(() => {});
  }, [
    client,
    channelId,
    autoLoad,
    pageSize,
    status,
    slice.attempted,
    slice.initialized,
    slice.isLoading,
  ]);

  const loadMore = useCallback(async () => {
    if (!channelId) return;
    const cur =
      getChatClientStore(client).getState().membersByChannel[channelId];
    if (!cur?.nextCursor || cur.isLoading) return;
    await client.fetchChannelMembers(channelId, {
      limit: pageSize,
      afterCursor: cur.nextCursor,
    });
  }, [client, channelId, pageSize]);

  const refresh = useCallback(async () => {
    if (!channelId) return;
    await client.fetchChannelMembers(channelId, { limit: pageSize });
  }, [client, channelId, pageSize]);

  return {
    members: slice.members,
    totalMembers: slice.totalMembers,
    hasMore: slice.nextCursor !== null,
    isLoading: slice.isLoading,
    initialized: slice.initialized,
    error: slice.error,
    loadMore,
    refresh,
  };
}

export interface UseReadReceiptsResult {
  myReadMessageId: string | null;
  myReceivedMessageId: string | null;
  peerReadByUser: Record<string, string>;
  peerReceivedByUser: Record<string, string>;
  /** Returns channel members whose `lastReadMessageId >= messageId` (for group read-receipt UX). */
  getReadBy: (messageId: string) => ChannelMember[];
  markRead: (messageId: string) => Promise<void>;
  markReceived: (messageId: string) => Promise<void>;
}

export function useReadReceipts(
  channelId: string | null | undefined,
): UseReadReceiptsResult {
  const client = useChatClient();
  const slice = useTopicSelector(
    getChatClientStore(client),
    channelId
      ? [CHAT_TOPICS.watermarks(channelId), CHAT_TOPICS.members(channelId)]
      : [],
    (s) => ({
      wm: channelId
        ? (s.watermarksByChannel[channelId] ?? EMPTY_WATERMARKS)
        : EMPTY_WATERMARKS,
      members: channelId
        ? (s.membersByChannel[channelId] ?? EMPTY_MEMBERS)
        : EMPTY_MEMBERS,
      stateRef: s,
    }),
    (a, b) => a.wm === b.wm && a.members === b.members,
  );

  const getReadBy = useCallback(
    (messageId: string) => {
      if (!channelId) return [];
      return selectMessageReadBy(slice.stateRef, channelId, messageId);
    },
    [channelId, slice.stateRef],
  );

  const markRead = useCallback(
    (messageId: string) => {
      if (!channelId) return Promise.resolve();
      return client.markChannelRead(channelId, messageId);
    },
    [client, channelId],
  );

  const markReceived = useCallback(
    (messageId: string) => {
      if (!channelId) return Promise.resolve();
      return client.markChannelReceived(channelId, messageId);
    },
    [client, channelId],
  );

  return {
    ...slice.wm,
    getReadBy,
    markRead,
    markReceived,
  };
}

// ---------------------------------------------------------------------------
// Attachments & Push Devices
// ---------------------------------------------------------------------------

export interface UseAttachmentUploaderResult {
  upload: (files: readonly AttachmentInput[]) => Promise<CompletedUploadBatch>;
  cancel: () => void;
  progress: UploadProgress | null;
  isUploading: boolean;
  error: ChatHouseError | null;
}

export function useAttachmentUploader(
  channelId: string | null | undefined,
): UseAttachmentUploaderResult {
  const client = useChatClient();
  const abortRef = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [error, setError] = useState<ChatHouseError | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsUploading(false);
  }, []);

  const upload = useCallback(
    async (files: readonly AttachmentInput[]) => {
      if (!channelId) {
        throw new ChatHouseError({
          code: "VALIDATION_ERROR",
          message: "Cannot upload attachments without a channelId.",
        });
      }
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setIsUploading(true);
      setError(null);
      setProgress(null);

      try {
        return await client.uploadAttachments(channelId, files, {
          signal: ctrl.signal,
          onProgress: setProgress,
        });
      } catch (err) {
        const wrapped =
          err instanceof ChatHouseError
            ? err
            : new ChatHouseError({
                code: "ATTACHMENT_FAILED",
                message: "Attachment upload failed",
                cause: err,
              });
        setError(wrapped);
        throw wrapped;
      } finally {
        setIsUploading(false);
        if (abortRef.current === ctrl) {
          abortRef.current = null;
        }
      }
    },
    [client, channelId],
  );

  return { upload, cancel, progress, isUploading, error };
}

export interface UseAttachmentUrlOptions {
  /** Set `false` to defer fetching until visible/needed (default `true`). */
  enabled?: boolean;
}

export interface UseAttachmentUrlResult {
  url: string | null;
  isLoading: boolean;
  error: ChatHouseError | null;
}

export function useAttachmentUrl(
  objectKey: string | null | undefined,
  options?: UseAttachmentUrlOptions,
): UseAttachmentUrlResult {
  const client = useChatClient();
  const enabled = options?.enabled ?? true;
  const [state, setState] = useState<UseAttachmentUrlResult>({
    url: null,
    isLoading: Boolean(objectKey && enabled),
    error: null,
  });

  useEffect(() => {
    if (!objectKey || !enabled) {
      setState({ url: null, isLoading: false, error: null });
      return;
    }

    let cancelled = false;
    let releaseFn: (() => void) | null = null;
    const ctrl = new AbortController();

    setState((prev) => ({ url: prev.url, isLoading: true, error: null }));

    client
      .acquireAttachmentUrl(objectKey, ctrl.signal)
      .then((res) => {
        if (cancelled) {
          res.release();
          return;
        }
        releaseFn = res.release;
        setState({ url: res.url, isLoading: false, error: null });
      })
      .catch((err) => {
        if (cancelled) return;
        const wrapped =
          err instanceof ChatHouseError
            ? err
            : new ChatHouseError({
                code: "ATTACHMENT_FAILED",
                message: "Failed to load attachment",
                cause: err,
              });
        setState({ url: null, isLoading: false, error: wrapped });
      });

    return () => {
      cancelled = true;
      ctrl.abort();
      releaseFn?.();
    };
  }, [client, objectKey, enabled]);

  return state;
}

export interface UseAttachmentDownloadResult {
  download: (objectKey: string, filename: string) => Promise<void>;
  isDownloading: boolean;
  error: ChatHouseError | null;
}

/** On-demand authenticated attachment download hook. */
export function useAttachmentDownload(): UseAttachmentDownloadResult {
  const client = useChatClient();
  const [isDownloading, setIsDownloading] = useState(false);
  const [error, setError] = useState<ChatHouseError | null>(null);

  const download = useCallback(
    async (objectKey: string, filename: string) => {
      setIsDownloading(true);
      setError(null);
      try {
        const { url } = await client.getAttachmentDownloadUrl(objectKey);
        if (typeof document !== "undefined") {
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = filename;
          anchor.rel = "noopener";
          document.body.appendChild(anchor);
          anchor.click();
          document.body.removeChild(anchor);
        }
      } catch (err) {
        const wrapped =
          err instanceof ChatHouseError
            ? err
            : new ChatHouseError({
                code: "ATTACHMENT_FAILED",
                message: "Failed to download attachment",
                cause: err,
              });
        setError(wrapped);
        throw wrapped;
      } finally {
        setIsDownloading(false);
      }
    },
    [client],
  );

  return { download, isDownloading, error };
}

export interface UsePushDevicesResult {
  register: (
    deviceToken: string,
    platform: PushPlatform,
  ) => Promise<{
    deviceToken: string;
    platform: PushPlatform;
    updatedAt: string;
  }>;
  unregister: (deviceToken: string) => Promise<void>;
  isPending: boolean;
  error: ChatHouseError | null;
}

export function usePushDevices(): UsePushDevicesResult {
  const client = useChatClient();
  const [isPending, setIsPending] = useState(false);
  const [error, setError] = useState<ChatHouseError | null>(null);

  const register = useCallback(
    async (deviceToken: string, platform: PushPlatform) => {
      setIsPending(true);
      setError(null);
      try {
        return await client.registerPushDevice(deviceToken, platform);
      } catch (err) {
        const wrapped =
          err instanceof ChatHouseError
            ? err
            : new ChatHouseError({
                code: "INTERNAL_ERROR",
                message: "Failed to register push device",
                cause: err,
              });
        setError(wrapped);
        throw wrapped;
      } finally {
        setIsPending(false);
      }
    },
    [client],
  );

  const unregister = useCallback(
    async (deviceToken: string) => {
      setIsPending(true);
      setError(null);
      try {
        await client.unregisterPushDevice(deviceToken);
      } catch (err) {
        const wrapped =
          err instanceof ChatHouseError
            ? err
            : new ChatHouseError({
                code: "INTERNAL_ERROR",
                message: "Failed to unregister push device",
                cause: err,
              });
        setError(wrapped);
        throw wrapped;
      } finally {
        setIsPending(false);
      }
    },
    [client],
  );

  return { register, unregister, isPending, error };
}
