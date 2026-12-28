import { useMemo, type ReactNode } from "react";
import type {
  ChatHouseError,
  ChatMessageMetadata,
  MessageAttachment,
  ThreadCommentMetadata,
} from "@chathouse/shared";
import {
  createChatClient,
  type ChatClient,
  type ChatClientConfig,
  type ChatStatus,
  type ChatUser,
  type Conversation,
} from "@chathouse/chat-core";
import {
  CHAT_TOPICS,
  computeConversationDisplayTitle,
  createEmptyTimeline,
  getChatClientStore,
  sortConversationIdsByActivity,
  type InternalConversation,
  type RawMessageRecord,
} from "@chathouse/chat-core/internal";
import { ChatProvider } from "@chathouse/chat-react";
import {
  createThreadsClient,
  type Thread,
  type ThreadsClient,
  type ThreadsClientConfig,
  type ThreadSortMode,
  type ThreadUser,
  type VoteValue,
} from "@chathouse/threads-core";
import {
  createEmptyBranch,
  getThreadsClientStore,
  makeBranchKey,
  THREADS_TOPICS,
  type RawCommentRecord,
} from "@chathouse/threads-core/internal";
import { ThreadsProvider } from "@chathouse/threads-react";

export type MockConversationInput = Pick<Conversation, "channelId"> &
  Partial<Omit<Conversation, "channelId">>;

export interface MockMessageInput {
  id: string;
  clientMsgId?: string;
  channelId: string;
  senderId: string;
  content: string;
  createdAt?: number;
  editedAt?: number | null;
  deletedAt?: number | null;
  attachments?: MessageAttachment[];
  metadata?: ChatMessageMetadata;
  replyToId?: string | null;
  forwardedFrom?: { channelId: string; messageId: string } | null;
  optimisticStatus?: "uploading" | "sending" | "failed";
  uploadProgress?: number;
  error?: ChatHouseError;
}

export interface MockCommentInput {
  id: string;
  threadId: string;
  parentId?: string | null;
  depth?: number;
  authorId: string;
  body: string;
  attachments?: MessageAttachment[];
  upvotes?: number;
  downvotes?: number;
  replyCount?: number;
  isPinned?: boolean;
  isEdited?: boolean;
  isDeleted?: boolean;
  metadata?: ThreadCommentMetadata;
  createdAt?: string;
  updatedAt?: string;
}

export interface MockChatSeed {
  status?: ChatStatus;
  currentUser?: ChatUser;
  config?: Partial<ChatClientConfig>;
  conversations?: MockConversationInput[];
  messagesByChannel?: Record<string, MockMessageInput[]>;
}

const DEFAULT_MOCK_CHAT_CONFIG: ChatClientConfig = {
  unreadCountCap: 99,
  fileSizeLimitBytes: 10 * 1024 * 1024,
  metadataLimitBytes: 1024,
  attachmentsLimitPerMessage: 10,
  retentionLimitDays: null,
  maxFrameSizeBytes: 65_536,
  maxConnectionsPerUser: 5,
  attachmentTypeAllowlist: ["*/*"],
  messageEditWindowSeconds: 900,
  messageDeleteWindowSeconds: 900,
  presenceEnabled: true,
  typingIndicatorsEnabled: true,
  dmCreationEnabled: true,
  groupCreationEnabled: true,
  dmDeletionEnabled: true,
  pushEnabled: true,
  pushHideMessageBody: false,
  typingTimeoutMillis: 3_000,
  presenceHeartbeatIntervalMillis: 10_000,
  presenceTimeoutMillis: 30_000,
};

function normalizeMockConversation(
  input: MockConversationInput,
): InternalConversation {
  const base: InternalConversation = {
    channelId: input.channelId,
    channelType: input.channelType ?? "group",
    name: input.name ?? null,
    displayTitle: input.displayTitle ?? "",
    isPublic: input.isPublic ?? false,
    metadata: input.metadata ?? {},
    createdAt: input.createdAt ?? 1_700_000_000_000,
    otherUser: input.otherUser ?? null,
    lastReceivedMessageId: input.lastReceivedMessageId ?? null,
    lastReadMessageId: input.lastReadMessageId ?? null,
    lastMessage: input.lastMessage ?? null,
    unreadCount: input.unreadCount ?? 0,
    hasUnread: input.hasUnread ?? (input.unreadCount ?? 0) > 0,
    mutedUntil: input.mutedUntil ?? null,
    localReadWatermarkId: null,
  };
  if (!base.displayTitle) {
    base.displayTitle = computeConversationDisplayTitle(base);
  }
  return base;
}

function normalizeMockMessage(input: MockMessageInput): RawMessageRecord {
  return {
    id: input.id,
    clientMsgId: input.clientMsgId,
    channelId: input.channelId,
    senderId: input.senderId,
    content: input.content,
    createdAt: input.createdAt ?? 1_700_000_000_000,
    editedAt: input.editedAt ?? null,
    deletedAt: input.deletedAt ?? null,
    attachments: input.attachments ?? [],
    metadata: input.metadata ?? {},
    replyToId: input.replyToId ?? null,
    forwardedFrom: input.forwardedFrom ?? null,
    optimisticStatus: input.optimisticStatus,
    uploadProgress: input.uploadProgress,
    error: input.error,
  };
}

function normalizeMockComment(input: MockCommentInput): RawCommentRecord {
  const nowIso = "2026-01-01T00:00:00Z";
  return {
    id: input.id,
    threadId: input.threadId,
    parentId: input.parentId ?? null,
    depth: input.depth ?? 0,
    authorId: input.authorId,
    body: input.body,
    attachments: input.attachments ?? [],
    upvotes: input.upvotes ?? 0,
    downvotes: input.downvotes ?? 0,
    replyCount: input.replyCount ?? 0,
    isPinned: input.isPinned ?? false,
    isEdited: input.isEdited ?? false,
    isDeleted: input.isDeleted ?? false,
    metadata: input.metadata ?? {},
    createdAt: input.createdAt ?? nowIso,
    updatedAt: input.updatedAt ?? input.createdAt ?? nowIso,
  };
}

/** Creates an offline, pre-seeded [`ChatClient`] suitable for unit tests and Storybook. */
export function createMockChatClient(seed?: MockChatSeed): ChatClient {
  const client = createChatClient({
    baseUrl: "https://mock.chathouse.local",
    session: { token: "mock_chat_session" },
    userId: seed?.currentUser?.userId ?? "user_mock",
    options: {
      autoConnect: false,
      autoJoinConversationsInBackground: false,
      tabHiddenDowngradeDelayMs: 0,
    },
    platform: {
      fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
    },
  });

  getChatClientStore(client).update(
    [
      CHAT_TOPICS.connection,
      CHAT_TOPICS.config,
      CHAT_TOPICS.currentUser,
      CHAT_TOPICS.conversations,
      ...Object.keys(seed?.messagesByChannel ?? {}).map((cid) =>
        CHAT_TOPICS.messages(cid),
      ),
    ],
    (s) => {
      const conversationsById: Record<string, InternalConversation> = {};
      for (const conv of seed?.conversations ?? []) {
        conversationsById[conv.channelId] = normalizeMockConversation(conv);
      }
      const messagesById = { ...s.messagesById };
      const timelines = { ...s.timelines };
      for (const [cid, list] of Object.entries(seed?.messagesByChannel ?? {})) {
        const normalized = list.map(normalizeMockMessage);
        const tl = createEmptyTimeline();
        tl.initialized = true;
        tl.messageIds = normalized.map((m) => m.id);
        timelines[cid] = tl;
        for (const m of normalized) {
          messagesById[m.id] = m;
        }
      }
      const currentUser: ChatUser = seed?.currentUser ?? {
        userId: "user_mock",
        displayName: "Mock User",
        avatarUrl: null,
        metadata: {},
      };
      return {
        ...s,
        connection: {
          status: seed?.status ?? "connected",
          latencyMs: 12,
          error: null,
        },
        config: { ...DEFAULT_MOCK_CHAT_CONFIG, ...seed?.config },
        currentUser,
        currentUserId: currentUser.userId,
        usersById: {
          ...s.usersById,
          [currentUser.userId]: {
            userId: currentUser.userId,
            displayName: currentUser.displayName,
            avatarUrl: currentUser.avatarUrl,
          },
        },
        conversationsById,
        sortedConversationIds: sortConversationIdsByActivity(conversationsById),
        inbox: { ...s.inbox, initialized: true },
        messagesById,
        timelines,
      };
    },
  );

  return client;
}

export function MockChatProvider({
  seed,
  children,
}: {
  seed?: MockChatSeed;
  children: ReactNode;
}) {
  const client = useMemo(() => createMockChatClient(seed), [seed]);
  return <ChatProvider client={client}>{children}</ChatProvider>;
}

export interface MockThreadsSeed {
  currentUser?: ThreadUser;
  config?: Partial<ThreadsClientConfig>;
  threads?: Thread[];
  comments?: MockCommentInput[];
  users?: ThreadUser[];
  myVotes?: Record<string, VoteValue>;
  sort?: ThreadSortMode;
}

const DEFAULT_MOCK_THREADS_CONFIG: ThreadsClientConfig = {
  appId: "1",
  maxDepth: 6,
  maxCommentBodyBytes: 10_000,
  fileSizeLimitBytes: 10 * 1024 * 1024,
  attachmentsLimitPerComment: 4,
  attachmentTypeAllowlist: ["*/*"],
  votingEnabled: true,
  downvotingEnabled: true,
  threadCreationEnabled: true,
  defaultSortMode: "hot",
  reportReasons: ["Spam", "Harassment", "Off-topic"],
  allowCustomReportReason: true,
};

/** Creates an offline, pre-seeded [`ThreadsClient`] suitable for unit tests and Storybook. */
export function createMockThreadsClient(seed?: MockThreadsSeed): ThreadsClient {
  const client = createThreadsClient({
    baseUrl: "https://mock-threads.chathouse.local",
    session: { token: "mock_threads_session" },
    userId: seed?.currentUser?.id ?? "user_mock",
    options: {
      autoBootstrap: false,
      autoHydrateVotes: false,
    },
    platform: {
      fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
    },
  });

  const sort = seed?.sort ?? "hot";
  const currentUser: ThreadUser = seed?.currentUser ?? {
    id: "user_mock",
    displayName: "Mock User",
    avatarUrl: null,
    metadata: {},
  };

  getThreadsClientStore(client).update(
    [THREADS_TOPICS.config, THREADS_TOPICS.currentUser],
    (s) => {
      const threadsById: Record<string, Thread> = {};
      for (const t of seed?.threads ?? []) {
        threadsById[t.id] = t;
      }
      const usersById: Record<string, ThreadUser> = {
        [currentUser.id]: currentUser,
      };
      for (const u of seed?.users ?? []) {
        usersById[u.id] = u;
      }
      const commentsById: Record<string, RawCommentRecord> = {};
      const branchesByKey = { ...s.branchesByKey };
      for (const input of seed?.comments ?? []) {
        const c = normalizeMockComment(input);
        commentsById[c.id] = c;
        const bKey = makeBranchKey(c.threadId, c.parentId, sort);
        const branch =
          branchesByKey[bKey] ??
          createEmptyBranch(c.threadId, c.parentId, sort);
        branchesByKey[bKey] = {
          ...branch,
          commentIds: [...branch.commentIds, c.id],
          total: branch.total + 1,
          initialized: true,
        };
      }

      return {
        ...s,
        config: { ...DEFAULT_MOCK_THREADS_CONFIG, ...seed?.config },
        currentUser,
        currentUserId: currentUser.id,
        threadsById,
        usersById,
        commentsById,
        branchesByKey,
        myVotesByCommentId: { ...(seed?.myVotes ?? {}) },
      };
    },
  );

  return client;
}

export function MockThreadsProvider({
  seed,
  children,
}: {
  seed?: MockThreadsSeed;
  children: ReactNode;
}) {
  const client = useMemo(() => createMockThreadsClient(seed), [seed]);
  return <ThreadsProvider client={client}>{children}</ThreadsProvider>;
}
