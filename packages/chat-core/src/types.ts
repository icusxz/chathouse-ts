import type {
  AttachmentInput,
  ChatChannelMetadata,
  ChatHouseError,
  ChatMessageMetadata,
  ChatUserMetadata,
  Logger,
  LogLevel,
  MessageAttachment,
  PlatformAdapter,
  SessionConfig,
  UploadProgress,
} from "@chathouse/shared";

export type ChatStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "displaced"
  | "disconnected_by_server";

export type ChannelType = "dm" | "group" | "self";

export type PushPlatform = "fcm" | "apns" | "apns_sandbox" | "expo";

/**
 * Optional event filters for a channel subscription.
 * Core message delivery and channel lifecycle events are always delivered.
 */
export interface ChannelEventExclusions {
  typing?: boolean;
  presence?: boolean;
  readReceipts?: boolean;
  deliveryReceipts?: boolean;
  reactions?: boolean;
  channelActivity?: boolean;
}

export type SubscriptionMode =
  | "active"
  | "inbox"
  | "background"
  | "manual"
  | { custom: ChannelEventExclusions };

/**
 * Inbox-tier exclusions for top visible/recent conversations:
 * suppresses reactions while keeping live typing indicators, presence dots,
 * DM read/delivery receipt ticks, and channel metadata/member updates fresh.
 */
export const INBOX_EVENT_EXCLUSIONS: Required<ChannelEventExclusions> = {
  typing: false,
  presence: false,
  readReceipts: false,
  deliveryReceipts: false,
  reactions: true,
  channelActivity: false,
};

/** Default background exclusions: suppress high-churn ephemeral events while keeping messages/deletes live. */
export const BACKGROUND_EVENT_EXCLUSIONS: Required<ChannelEventExclusions> = {
  typing: true,
  presence: true,
  readReceipts: true,
  deliveryReceipts: true,
  reactions: true,
  channelActivity: false,
};

export const ACTIVE_EVENT_EXCLUSIONS: Required<ChannelEventExclusions> = {
  typing: false,
  presence: false,
  readReceipts: false,
  deliveryReceipts: false,
  reactions: false,
  channelActivity: false,
};

/** Effective app capabilities and limits configured for your Chat app. */
export interface ChatClientConfig {
  unreadCountCap: number;
  fileSizeLimitBytes: number;
  metadataLimitBytes: number;
  attachmentsLimitPerMessage: number;
  retentionLimitDays: number | null;
  maxFrameSizeBytes: number;
  maxConnectionsPerUser: number;
  attachmentTypeAllowlist: string[];
  messageEditWindowSeconds: number | null;
  messageDeleteWindowSeconds: number | null;
  presenceEnabled: boolean;
  typingIndicatorsEnabled: boolean;
  dmCreationEnabled: boolean;
  groupCreationEnabled: boolean;
  dmDeletionEnabled: boolean;
  pushEnabled: boolean;
  pushHideMessageBody: boolean;
  typingTimeoutMillis: number;
  presenceHeartbeatIntervalMillis: number;
  presenceTimeoutMillis: number;
}

export interface UserSummary {
  userId: string;
  displayName: string | null;
  avatarUrl: string | null;
}

export interface ChatUser extends UserSummary {
  metadata: ChatUserMetadata;
  suspendedUntil?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface ChannelMember extends UserSummary {
  joinedAt: number;
  isOnline: boolean;
  lastReceivedMessageId: string | null;
  lastReadMessageId: string | null;
}

export interface LastMessagePreview {
  messageId: string;
  senderId: string;
  sender: UserSummary | null;
  previewText: string;
  isDeleted: boolean;
  attachmentCount: number;
  createdAt: number;
}

export type UnreadBadge =
  { kind: "none" } | { kind: "dot" } | { kind: "count"; label: string };

export type LastMessageReceiptStatus = "none" | "sent" | "delivered" | "read";

export interface Conversation {
  channelId: string;
  channelType: ChannelType;
  name: string | null;
  /** Ready-to-render title: group `name`, DM peer's displayName/userId, or `"Saved Messages"`. */
  displayTitle: string;
  isPublic: boolean;
  metadata: ChatChannelMetadata;
  createdAt: number;
  otherUser: ChannelMember | null;
  lastReceivedMessageId: string | null;
  lastReadMessageId: string | null;
  lastMessage: LastMessagePreview | null;
  unreadCount: number;
  hasUnread: boolean;
  /** Epoch ms until which push notifications are muted (`null` or `<= now` means unmuted). */
  mutedUntil: number | null;
}

/** @internal */
export interface InternalConversation extends Conversation {
  /** Highest message ID locally read on this device; clears once newer messages arrive. */
  localReadWatermarkId?: string | null;
  lastMessageSource?: "hydrated" | "live" | "reconciled";
}

export interface GroupedReaction {
  emoji: string;
  count: number;
  userIds: string[];
  reactedByMe: boolean;
}

export type MessageDeliveryStatus =
  "uploading" | "sending" | "sent" | "delivered" | "read" | "failed";

export interface ChatMessage {
  /** Unique message ID (uses a temporary client ID until confirmed). */
  id: string;
  clientMsgId?: string;
  channelId: string;
  senderId: string;
  sender: UserSummary | null;
  content: string;
  createdAt: number;
  editedAt: number | null;
  deletedAt: number | null;
  isDeleted: boolean;
  isMine: boolean;
  status: MessageDeliveryStatus;
  uploadProgress?: number;
  error?: ChatHouseError;
  attachments: MessageAttachment[];
  metadata: ChatMessageMetadata;
  replyToId: string | null;
  /** The message being replied to, when available. */
  replyTo: ChatMessage | null;
  forwardedFrom: { channelId: string; messageId: string } | null;
  reactions: GroupedReaction[];
  canEdit: boolean;
  canDelete: boolean;
}

export interface SendMessageInput {
  text?: string;
  files?: readonly AttachmentInput[];
  /** Pre-uploaded attachment batch token (for staged draft composers). */
  preuploaded?: {
    uploadToken: string;
    objectKeys: string[];
    attachments?: MessageAttachment[];
  };
  replyToMessageId?: string;
  metadata?: ChatMessageMetadata;
  onUploadProgress?: (progress: UploadProgress) => void;
  signal?: AbortSignal;
}

export interface ForwardMessageResult {
  targetChannelId: string;
  clientMsgId: string;
  messageId: string | null;
  error: ChatHouseError | null;
}

export interface MuteDurationInput {
  /** ISO string, Date, epoch ms, duration shorthand (`"15m"`, `"1h"`, `"8h"`, `"24h"`, `"7d"`), or `"forever"`. */
  until: Date | number | string | "forever";
}

export interface ChatClientBehaviorOptions {
  /** Automatically connect on initialization (default `true`). */
  autoConnect?: boolean;
  /** Maximum number of inbox pages to preload automatically on connect (default `5`; set `1` for only the first page). */
  maxAutoHydratePages?: number;
  /** Automatically preload all inbox pages on connect (default `false`). */
  hydrateAllConversations?: boolean;
  /** Automatically subscribe to loaded conversations for live unread updates (default `true`). */
  autoJoinConversationsInBackground?: boolean;
  /** Number of recent conversations subscribed with live presence and receipt updates (default `25`). */
  liveInboxChannels?: number;
  /** Maximum background conversations kept subscribed for unread updates (default `150`). */
  maxBackgroundChannels?: number;
  /** Minimum delay (ms) between paced background sync requests (default `250`). */
  backgroundQuerySpacingMs?: number;
  /** Pause high-frequency updates (typing, presence) after the tab stays hidden for this duration in ms (default `15_000`; `0` disables). */
  tabHiddenDowngradeDelayMs?: number;
  /** Automatically send delivery receipts when messages arrive from other users (default `true`). */
  autoMarkDelivered?: boolean;
  /** Timeout (ms) for realtime requests (default `15_000`). */
  rpcTimeoutMs?: number;
  /** Grace delay (ms) before releasing a channel subscription when a view unmounts (default `50`). */
  subscriptionReleaseGraceMs?: number;
}

export interface ChatClientOptions {
  baseUrl: string;
  /** Optional custom WebSocket URL when realtime traffic is served from a separate host. */
  wsUrl?: string;
  session: SessionConfig;
  /** Optional current user ID when already known by your app. */
  userId?: string;
  options?: ChatClientBehaviorOptions;
  platform?: Partial<PlatformAdapter>;
  logger?: LogLevel | Logger;
}

export interface ChatDomainEventMap {
  "status:change": {
    status: ChatStatus;
    previousStatus: ChatStatus;
    latencyMs: number | null;
  };
  "message:received": {
    message: ChatMessage;
    channelId: string;
    isActiveChannel: boolean;
  };
  "message:updated": { message: ChatMessage; channelId: string };
  "message:deleted": {
    channelId: string;
    messageId: string;
    deletedAt: number;
  };
  "channel:created": { conversation: Conversation };
  "channel:deleted": { channelId: string; deletedByUserId: string };
  "channel:updated": {
    channelId: string;
    updatedByUserId: string;
    metadata: ChatChannelMetadata;
  };
  "member:left": { channelId: string; userId: string };
  "reaction:updated": {
    channelId: string;
    messageId: string;
    userId: string;
    emoji: string | null;
  };
  "typing:change": { channelId: string; userId: string; isTyping: boolean };
  "presence:change": {
    channelId: string;
    userId: string;
    action: "joined" | "left";
    onlineCount: number;
  };
  "receipt:read": {
    channelId: string;
    userId: string;
    lastReadMessageId: string;
  };
  "receipt:delivered": {
    channelId: string;
    userId: string;
    lastReceivedMessageId: string;
  };
  error: { error: ChatHouseError };
}

export interface ChatClientInspectSnapshot {
  status: ChatStatus;
  latencyMs: number | null;
  currentUserId: string | null;
  conversationCount: number;
  hydratedChannelCount: number;
  activeSubscriptions: Array<{
    channelId: string;
    exclusions: Required<ChannelEventExclusions>;
  }>;
  syncCursors: Record<string, string | null>;
  blobCacheEntries: number;
}
