import type {
  ChatChannelMetadata,
  ChatHouseError,
  ChatMessageMetadata,
  MessageAttachment,
} from "@chathouse/shared";
import {
  compareSnowflakeAsc,
  compareSnowflakeDesc,
  maxSnowflake,
  TopicStore,
} from "@chathouse/shared/internal";
import type {
  ChannelMember,
  ChatClientConfig,
  ChatMessage,
  ChatStatus,
  ChatUser,
  Conversation,
  GroupedReaction,
  InternalConversation,
  LastMessagePreview,
  LastMessageReceiptStatus,
  MessageDeliveryStatus,
  UnreadBadge,
  UserSummary,
} from "./types";

export interface RawMessageRecord {
  id: string;
  clientMsgId?: string;
  channelId: string;
  senderId: string;
  content: string;
  createdAt: number;
  editedAt: number | null;
  deletedAt: number | null;
  attachments: MessageAttachment[];
  metadata: ChatMessageMetadata;
  replyToId: string | null;
  forwardedFrom: { channelId: string; messageId: string } | null;
  /** Optimistic-only delivery state override (`uploading` | `sending` | `failed`). */
  optimisticStatus?: "uploading" | "sending" | "failed";
  uploadProgress?: number;
  error?: ChatHouseError;
}

export interface ChannelTimelineSlice {
  /** Confirmed server message IDs sorted chronologically (oldest -> newest). */
  messageIds: string[];
  /** Optimistic messages keyed by `clientMsgId` sorted by `createdAt`. */
  optimisticIds: string[];
  olderCursor: string | null;
  newerCursor: string | null;
  hasOlder: boolean;
  hasNewer: boolean;
  isLoading: boolean;
  isLoadingOlder: boolean;
  isLoadingNewer: boolean;
  isSyncing: boolean;
  initialized: boolean;
  attempted: boolean;
  error: ChatHouseError | null;
}

export interface ChannelMembersSlice {
  members: ChannelMember[];
  totalMembers: number;
  nextCursor: string | null;
  isLoading: boolean;
  initialized: boolean;
  attempted: boolean;
  error: ChatHouseError | null;
}

export interface ChannelPresenceSlice {
  onlineCount: number;
  knownOnline: Record<string, boolean>;
}

export interface ChannelWatermarksSlice {
  myReadMessageId: string | null;
  myReceivedMessageId: string | null;
  peerReadByUser: Record<string, string>;
  peerReceivedByUser: Record<string, string>;
}

export interface ChatStoreState {
  connection: {
    status: ChatStatus;
    latencyMs: number | null;
    error: ChatHouseError | null;
  };
  config: ChatClientConfig | null;
  currentUser: ChatUser | null;
  currentUserId: string | null;
  usersById: Record<string, UserSummary>;

  conversationsById: Record<string, InternalConversation>;
  sortedConversationIds: string[];
  inbox: {
    nextCursor: string | null;
    isLoading: boolean;
    isHydratingAll: boolean;
    initialized: boolean;
    attempted: boolean;
    error: ChatHouseError | null;
  };

  timelines: Record<string, ChannelTimelineSlice>;
  messagesById: Record<string, RawMessageRecord>;
  optimisticByClientId: Record<string, RawMessageRecord>;
  reactionsByMessage: Record<string, Record<string, string>>;
  typingByChannel: Record<string, Record<string, number>>;
  presenceByChannel: Record<string, ChannelPresenceSlice>;
  membersByChannel: Record<string, ChannelMembersSlice>;
  watermarksByChannel: Record<string, ChannelWatermarksSlice>;
}

export function createInitialChatState(initialUserId?: string): ChatStoreState {
  return {
    connection: {
      status: "idle",
      latencyMs: null,
      error: null,
    },
    config: null,
    currentUser: null,
    currentUserId: initialUserId ?? null,
    usersById: {},
    conversationsById: {},
    sortedConversationIds: [],
    inbox: {
      nextCursor: null,
      isLoading: false,
      isHydratingAll: false,
      initialized: false,
      attempted: false,
      error: null,
    },
    timelines: {},
    messagesById: {},
    optimisticByClientId: {},
    reactionsByMessage: {},
    typingByChannel: {},
    presenceByChannel: {},
    membersByChannel: {},
    watermarksByChannel: {},
  };
}

export const CHAT_TOPICS = {
  connection: "connection",
  config: "config",
  currentUser: "currentUser",
  conversations: "conversations",
  channel: (channelId: string) => `channel:${channelId}`,
  messages: (channelId: string) => `messages:${channelId}`,
  message: (messageId: string) => `message:${messageId}`,
  reactions: (messageId: string) => `reactions:${messageId}`,
  typing: (channelId: string) => `typing:${channelId}`,
  presence: (channelId: string) => `presence:${channelId}`,
  members: (channelId: string) => `members:${channelId}`,
  watermarks: (channelId: string) => `watermarks:${channelId}`,
} as const;

export function createEmptyTimeline(): ChannelTimelineSlice {
  return {
    messageIds: [],
    optimisticIds: [],
    olderCursor: null,
    newerCursor: null,
    hasOlder: false,
    hasNewer: false,
    isLoading: false,
    isLoadingOlder: false,
    isLoadingNewer: false,
    isSyncing: false,
    initialized: false,
    attempted: false,
    error: null,
  };
}

export function computeConversationDisplayTitle(conv: {
  channelType: Conversation["channelType"];
  name: string | null;
  otherUser: ChannelMember | null;
  channelId: string;
}): string {
  if (conv.channelType === "self") return conv.name?.trim() || "Saved Messages";
  if (conv.channelType === "dm") {
    return (
      conv.otherUser?.displayName?.trim() ||
      conv.otherUser?.userId ||
      `DM ${conv.channelId}`
    );
  }
  return conv.name?.trim() || `Group ${conv.channelId}`;
}

export function sortConversationIdsByActivity(
  conversationsById: Record<string, Conversation>,
): string[] {
  return Object.values(conversationsById)
    .sort((a, b) => {
      if (Boolean(a.lastMessage) !== Boolean(b.lastMessage)) {
        return a.lastMessage ? -1 : 1;
      }
      if (a.lastMessage && b.lastMessage) {
        const cmp = compareSnowflakeDesc(
          a.lastMessage.messageId,
          b.lastMessage.messageId,
        );
        if (cmp !== 0) return cmp;
      } else if (a.createdAt !== b.createdAt) {
        return b.createdAt - a.createdAt;
      }
      return compareSnowflakeDesc(a.channelId, b.channelId);
    })
    .map((c) => c.channelId);
}

/**
 * Merges a hydrated `ConversationItem` with any existing local state.
 *
 * - Uses `localReadWatermarkId` (rather than a sticky boolean) so offline messages arriving
 *   after a local read always surface their unread badge on reconnect.
 * - Trusts server `unreadCount` when another device advances `lastReadMessageId` so
 *   multi-device reads clear stale local badges cleanly.
 */
export function mergeConversation(
  previous: InternalConversation | undefined,
  incoming: InternalConversation,
): InternalConversation {
  if (!previous) {
    return {
      ...incoming,
      displayTitle: computeConversationDisplayTitle(incoming),
      unreadCount: incoming.unreadCount ?? 0,
      hasUnread: incoming.hasUnread ?? (incoming.unreadCount ?? 0) > 0,
      localReadWatermarkId: incoming.localReadWatermarkId ?? null,
    };
  }

  const prevTail = previous.lastMessage;
  const incTail = incoming.lastMessage;
  const keepPrevTail =
    prevTail !== null &&
    (incTail === null ||
      compareSnowflakeAsc(prevTail.messageId, incTail.messageId) > 0 ||
      (prevTail.messageId === incTail.messageId &&
        (previous.lastMessageSource === "live" ||
          previous.lastMessageSource === "reconciled")));
  const effectiveTail = keepPrevTail ? prevTail : incTail;

  const remoteAdvancedRead =
    incoming.lastReadMessageId !== null &&
    (previous.lastReadMessageId === null ||
      compareSnowflakeAsc(
        incoming.lastReadMessageId,
        previous.lastReadMessageId,
      ) > 0);

  let localReadWatermarkId = previous.localReadWatermarkId ?? null;
  let unreadCount: number;
  let hasUnread: boolean;

  if (remoteAdvancedRead) {
    // Another device read further ahead than we knew -> trust server's fresh count (including 0!).
    localReadWatermarkId = null;
    unreadCount = incoming.unreadCount;
    hasUnread = unreadCount > 0;
  } else if (localReadWatermarkId !== null) {
    const newerThanLocalRead =
      effectiveTail !== null &&
      compareSnowflakeAsc(effectiveTail.messageId, localReadWatermarkId) > 0;
    if (newerThanLocalRead) {
      // Offline or new messages arrived after our local read -> clear local override and show real count.
      localReadWatermarkId = null;
      unreadCount = incoming.unreadCount;
      hasUnread = unreadCount > 0;
    } else {
      unreadCount = 0;
      hasUnread = false;
    }
  } else if (keepPrevTail) {
    // Local store already received live messages ahead of this hydrated snapshot.
    unreadCount = Math.max(previous.unreadCount, incoming.unreadCount);
    hasUnread = unreadCount > 0;
  } else {
    unreadCount = incoming.unreadCount;
    hasUnread = unreadCount > 0;
  }

  const merged: InternalConversation = {
    ...previous,
    ...incoming,
    lastMessage: effectiveTail,
    lastMessageSource: keepPrevTail
      ? previous.lastMessageSource
      : incoming.lastMessageSource,
    unreadCount,
    hasUnread,
    localReadWatermarkId,
    lastReadMessageId:
      maxSnowflake(previous.lastReadMessageId, incoming.lastReadMessageId) ??
      null,
    lastReceivedMessageId:
      maxSnowflake(
        previous.lastReceivedMessageId,
        incoming.lastReceivedMessageId,
      ) ?? null,
    displayTitle: "",
  };
  merged.displayTitle = computeConversationDisplayTitle(merged);
  return merged;
}

export function formatUnreadBadge(
  unreadCount: number,
  hasUnread: boolean,
  cap: number | null | undefined,
): UnreadBadge {
  if (!hasUnread) return { kind: "none" };
  if (cap === null || cap === undefined || cap === 0 || unreadCount <= 0) {
    return { kind: "dot" };
  }
  return {
    kind: "count",
    label: unreadCount > cap ? `${cap}+` : String(unreadCount),
  };
}

export function computeLastMessageReceiptStatus(
  conversation: Conversation,
  currentUserId: string | null,
  watermarks?: ChannelWatermarksSlice,
): LastMessageReceiptStatus {
  const tail = conversation.lastMessage;
  if (!tail || !currentUserId || tail.senderId !== currentUserId) return "none";
  if (conversation.channelType === "self") return "none";
  if (conversation.channelType !== "dm") return "sent";

  const peerId = conversation.otherUser?.userId;
  const peerRead = maxSnowflake(
    peerId ? watermarks?.peerReadByUser[peerId] : undefined,
    conversation.otherUser?.lastReadMessageId,
  );
  if (peerRead && compareSnowflakeAsc(peerRead, tail.messageId) >= 0) {
    return "read";
  }
  const peerDelivered = maxSnowflake(
    peerId ? watermarks?.peerReceivedByUser[peerId] : undefined,
    conversation.otherUser?.lastReceivedMessageId,
  );
  if (
    peerDelivered &&
    compareSnowflakeAsc(peerDelivered, tail.messageId) >= 0
  ) {
    return "delivered";
  }
  return "sent";
}

export function groupMessageReactions(
  byUser: Record<string, string> | undefined,
  currentUserId: string | null,
): GroupedReaction[] {
  if (!byUser) return [];
  const groups = new Map<string, string[]>();
  for (const [userId, emoji] of Object.entries(byUser)) {
    let list = groups.get(emoji);
    if (!list) {
      list = [];
      groups.set(emoji, list);
    }
    list.push(userId);
  }
  return Array.from(groups.entries()).map(([emoji, userIds]) => ({
    emoji,
    count: userIds.length,
    userIds,
    reactedByMe: currentUserId !== null && userIds.includes(currentUserId),
  }));
}

function computeMessageDeliveryStatus(
  raw: RawMessageRecord,
  isMine: boolean,
  conv: Conversation | undefined,
  watermarks: ChannelWatermarksSlice | undefined,
): MessageDeliveryStatus {
  if (raw.optimisticStatus) return raw.optimisticStatus;
  if (!isMine || !conv || conv.channelType === "self") return "sent";

  if (conv.channelType === "dm") {
    const peerId = conv.otherUser?.userId;
    const peerRead = maxSnowflake(
      peerId ? watermarks?.peerReadByUser[peerId] : undefined,
      conv.otherUser?.lastReadMessageId,
    );
    if (peerRead && compareSnowflakeAsc(peerRead, raw.id) >= 0) return "read";
    const peerDelivered = maxSnowflake(
      peerId ? watermarks?.peerReceivedByUser[peerId] : undefined,
      conv.otherUser?.lastReceivedMessageId,
    );
    if (peerDelivered && compareSnowflakeAsc(peerDelivered, raw.id) >= 0)
      return "delivered";
  }
  return "sent";
}

/**
 * Projects a normalized [`RawMessageRecord`] into an enriched, UI-ready [`ChatMessage`]
 * with resolved `sender`, 1-hop `replyTo`, grouped `reactions`, delivery status, and
 * live `canEdit`/`canDelete` capability flags.
 */
export function selectEnrichedMessage(
  state: ChatStoreState,
  raw: RawMessageRecord,
  nowMs: number,
  includeReplyParent = true,
): ChatMessage {
  const isMine =
    state.currentUserId !== null && raw.senderId === state.currentUserId;
  const isDeleted = raw.deletedAt !== null;
  const conv = state.conversationsById[raw.channelId];
  const watermarks = state.watermarksByChannel[raw.channelId];
  const config = state.config;

  const sender =
    state.usersById[raw.senderId] ??
    (conv?.otherUser?.userId === raw.senderId
      ? {
          userId: conv.otherUser.userId,
          displayName: conv.otherUser.displayName,
          avatarUrl: conv.otherUser.avatarUrl,
        }
      : null);

  let replyTo: ChatMessage | null = null;
  if (includeReplyParent && raw.replyToId) {
    const parentRaw = state.messagesById[raw.replyToId];
    if (parentRaw) {
      replyTo = selectEnrichedMessage(state, parentRaw, nowMs, false);
    }
  }

  const ageSec = Math.max(0, (nowMs - raw.createdAt) / 1000);
  const canEdit =
    isMine &&
    !isDeleted &&
    !raw.optimisticStatus &&
    (config?.messageEditWindowSeconds === null ||
      config?.messageEditWindowSeconds === undefined ||
      (config.messageEditWindowSeconds > 0 &&
        ageSec <= config.messageEditWindowSeconds));

  const canDelete =
    isMine &&
    !isDeleted &&
    !raw.optimisticStatus &&
    (config?.messageDeleteWindowSeconds === null ||
      config?.messageDeleteWindowSeconds === undefined ||
      (config.messageDeleteWindowSeconds > 0 &&
        ageSec <= config.messageDeleteWindowSeconds));

  return {
    id: raw.id,
    clientMsgId: raw.clientMsgId,
    channelId: raw.channelId,
    senderId: raw.senderId,
    sender,
    content: isDeleted ? "" : raw.content,
    createdAt: raw.createdAt,
    editedAt: raw.editedAt,
    deletedAt: raw.deletedAt,
    isDeleted,
    isMine,
    status: computeMessageDeliveryStatus(raw, isMine, conv, watermarks),
    uploadProgress: raw.uploadProgress,
    error: raw.error,
    attachments: isDeleted ? [] : raw.attachments,
    metadata: raw.metadata,
    replyToId: raw.replyToId,
    replyTo,
    forwardedFrom: raw.forwardedFrom,
    reactions: groupMessageReactions(
      state.reactionsByMessage[raw.id],
      state.currentUserId,
    ),
    canEdit,
    canDelete,
  };
}

export function mergeSortedMessageIds(
  existing: readonly string[],
  incoming: readonly string[],
): string[] {
  const seen = new Set<string>(existing);
  for (const id of incoming) {
    seen.add(id);
  }
  return Array.from(seen).sort(compareSnowflakeAsc);
}

function truncateGraphemes(text: string, maxGraphemes: number): string {
  if (text.length <= maxGraphemes) return text;
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const segmenter = new Intl.Segmenter(undefined, {
      granularity: "grapheme",
    });
    let out = "";
    let count = 0;
    for (const seg of segmenter.segment(text)) {
      if (count >= maxGraphemes - 1) {
        return `${out.trimEnd()}…`;
      }
      out += seg.segment;
      count += 1;
    }
    return text;
  }
  // Safe Unicode code-point fallback (avoids UTF-16 lone surrogate splits).
  const codePoints = Array.from(text);
  if (codePoints.length <= maxGraphemes) return text;
  return `${codePoints
    .slice(0, maxGraphemes - 1)
    .join("")
    .trimEnd()}…`;
}

export function buildPreviewFromMessage(
  raw: RawMessageRecord,
  sender: UserSummary | null,
): LastMessagePreview {
  const normalized = raw.content.replace(/\s+/g, " ").trim();
  const previewText = truncateGraphemes(normalized, 160);
  return {
    messageId: raw.id,
    senderId: raw.senderId,
    sender,
    previewText: raw.deletedAt !== null ? "" : previewText,
    isDeleted: raw.deletedAt !== null,
    attachmentCount: raw.deletedAt !== null ? 0 : raw.attachments.length,
    createdAt: raw.createdAt,
  };
}

/** Returns channel members whose `lastReadMessageId >= messageId` (for group read-receipt UX). */
export function selectMessageReadBy(
  state: ChatStoreState,
  channelId: string,
  messageId: string,
): ChannelMember[] {
  const membersSlice = state.membersByChannel[channelId];
  const watermarks = state.watermarksByChannel[channelId];
  if (!membersSlice) return [];
  const out: ChannelMember[] = [];
  for (const member of membersSlice.members) {
    if (member.userId === state.currentUserId) continue;
    const effectiveRead = maxSnowflake(
      watermarks?.peerReadByUser[member.userId],
      member.lastReadMessageId,
    );
    if (effectiveRead && compareSnowflakeAsc(effectiveRead, messageId) >= 0) {
      out.push(member);
    }
  }
  return out;
}

export function applyMetadataPatch(
  current: ChatChannelMetadata,
  next: ChatChannelMetadata,
): ChatChannelMetadata {
  return { ...current, ...next };
}

export type ChatTopicStore = TopicStore<ChatStoreState>;

export const CHAT_STORE_SYMBOL = Symbol.for("@chathouse/chat-core/store");

/** @internal */
export function getChatClientStore(client: object): ChatTopicStore {
  const store = (client as Record<symbol, ChatTopicStore | undefined>)[
    CHAT_STORE_SYMBOL
  ];
  if (!store) {
    throw new Error("Invalid ChatClient instance.");
  }
  return store;
}
