import type {
  AttachmentKind,
  ImageMetadata,
  MessageAttachment,
  ThreadCommentMetadata,
  ThreadMetadata,
  VoiceMetadata,
} from "@chathouse/shared";
import type { TopicStore } from "@chathouse/shared/internal";
import type {
  Comment,
  Thread,
  ThreadsClientConfig,
  ThreadSortMode,
  ThreadUser,
  VoteValue,
} from "./types";

/** Serialized attachment shape returned by the Threads API. @internal */
export interface WireAttachment {
  objectKey: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  crc32c?: string | null;
  kind?: AttachmentKind;
  mediaMetadata?: { image: ImageMetadata } | { voice: VoiceMetadata } | null;
  imageMetadata?: ImageMetadata;
  voiceMetadata?: VoiceMetadata;
}

export interface WireCommentNode {
  id: string;
  parentId: string | null;
  depth: number;
  authorId: string;
  body: string;
  attachments: WireAttachment[];
  upvotes: number;
  downvotes: number;
  replyCount: number;
  isPinned: boolean;
  isEdited: boolean;
  isDeleted: boolean;
  metadata: ThreadCommentMetadata;
  createdAt: string;
  updatedAt: string;
}

export interface WireThreadResponse {
  id: string;
  title: string | null;
  subtitle: string | null;
  body: string | null;
  isLocked: boolean;
  isArchived: boolean;
  maxDepth: number;
  commentCount: number;
  attachments: WireAttachment[];
  metadata: ThreadMetadata;
  createdAt: string;
  updatedAt: string;
}

export interface RawCommentRecord {
  id: string;
  threadId: string;
  parentId: string | null;
  depth: number;
  authorId: string;
  body: string;
  attachments: MessageAttachment[];
  upvotes: number;
  downvotes: number;
  replyCount: number;
  isPinned: boolean;
  isEdited: boolean;
  isDeleted: boolean;
  metadata: ThreadCommentMetadata;
  createdAt: string;
  updatedAt: string;
}

export interface CommentBranchSlice {
  threadId: string;
  parentId: string | null;
  sort: ThreadSortMode;
  commentIds: string[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  isLoading: boolean;
  isLoadingMore: boolean;
  initialized: boolean;
}

export interface ThreadsStoreState {
  config: ThreadsClientConfig | null;
  currentUser: ThreadUser | null;
  currentUserId: string | null;
  threadsById: Record<string, Thread>;
  threadLoadingById: Record<string, boolean>;
  commentsById: Record<string, RawCommentRecord>;
  branchesByKey: Record<string, CommentBranchSlice>;
  usersById: Record<string, ThreadUser>;
  myVotesByCommentId: Record<string, VoteValue>;
}

export function createInitialThreadsState(
  initialUserId?: string,
): ThreadsStoreState {
  return {
    config: null,
    currentUser: null,
    currentUserId: initialUserId ?? null,
    threadsById: {},
    threadLoadingById: {},
    commentsById: {},
    branchesByKey: {},
    usersById: {},
    myVotesByCommentId: {},
  };
}

export function makeBranchKey(
  threadId: string,
  parentId: string | null,
  sort: ThreadSortMode,
): string {
  return `${threadId}::${parentId ?? "root"}::${sort}`;
}

export function createEmptyBranch(
  threadId: string,
  parentId: string | null,
  sort: ThreadSortMode,
): CommentBranchSlice {
  return {
    threadId,
    parentId,
    sort,
    commentIds: [],
    total: 0,
    offset: 0,
    limit: 20,
    hasMore: false,
    isLoading: false,
    isLoadingMore: false,
    initialized: false,
  };
}

export const THREADS_TOPICS = {
  config: "config",
  currentUser: "currentUser",
  thread: (threadId: string) => `thread:${threadId}`,
  branch: (key: string) => `branch:${key}`,
  comment: (commentId: string) => `comment:${commentId}`,
  vote: (commentId: string) => `vote:${commentId}`,
} as const;

export function normalizeWireAttachment(
  raw: WireAttachment,
): MessageAttachment {
  const imageMetadata =
    raw.imageMetadata ??
    (raw.mediaMetadata && "image" in raw.mediaMetadata
      ? raw.mediaMetadata.image
      : undefined);
  const voiceMetadata =
    raw.voiceMetadata ??
    (raw.mediaMetadata && "voice" in raw.mediaMetadata
      ? raw.mediaMetadata.voice
      : undefined);

  const kind: AttachmentKind =
    raw.kind ?? (imageMetadata ? "image" : voiceMetadata ? "voice" : "file");

  return {
    objectKey: raw.objectKey,
    filename: raw.filename,
    contentType: raw.contentType,
    sizeBytes: raw.sizeBytes,
    kind,
    ...(imageMetadata ? { imageMetadata } : {}),
    ...(voiceMetadata ? { voiceMetadata } : {}),
  };
}

export function normalizeWireThread(raw: WireThreadResponse): Thread {
  return {
    ...raw,
    attachments: (raw.attachments ?? []).map(normalizeWireAttachment),
    metadata: (raw.metadata ?? {}) as ThreadMetadata,
  };
}

export function normalizeWireComment(
  threadId: string,
  raw: WireCommentNode,
): RawCommentRecord {
  return {
    id: raw.id,
    threadId,
    parentId: raw.parentId ?? null,
    depth: raw.depth,
    authorId: raw.authorId,
    body: raw.isDeleted ? "" : raw.body,
    attachments: raw.isDeleted
      ? []
      : (raw.attachments ?? []).map(normalizeWireAttachment),
    upvotes: raw.upvotes,
    downvotes: raw.downvotes,
    replyCount: raw.replyCount,
    isPinned: raw.isPinned,
    isEdited: raw.isEdited,
    isDeleted: raw.isDeleted,
    metadata: (raw.metadata ?? {}) as ThreadCommentMetadata,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

/**
 * Projects a normalized [`RawCommentRecord`] into a UI-ready [`Comment`] with
 * resolved `author`, `myVote`, `score`, and derived capability flags (`canReply`,
 * `canEdit`, `canDelete`).
 */
export function selectEnrichedComment(
  state: ThreadsStoreState,
  raw: RawCommentRecord,
): Comment {
  const thread = state.threadsById[raw.threadId];
  const isMine =
    state.currentUserId !== null && raw.authorId === state.currentUserId;
  const writable = thread ? !thread.isLocked && !thread.isArchived : true;
  const maxDepth = thread?.maxDepth ?? state.config?.maxDepth ?? 6;
  const myVote: VoteValue = state.myVotesByCommentId[raw.id] ?? 0;

  return {
    id: raw.id,
    threadId: raw.threadId,
    parentId: raw.parentId,
    depth: raw.depth,
    authorId: raw.authorId,
    author: state.usersById[raw.authorId] ?? null,
    body: raw.isDeleted ? "" : raw.body,
    attachments: raw.isDeleted ? [] : raw.attachments,
    upvotes: raw.upvotes,
    downvotes: raw.downvotes,
    score: raw.upvotes - raw.downvotes,
    replyCount: raw.replyCount,
    isPinned: raw.isPinned,
    isEdited: raw.isEdited,
    isDeleted: raw.isDeleted,
    isMine,
    myVote,
    canReply: writable && !raw.isDeleted && raw.depth < maxDepth,
    canEdit: writable && isMine && !raw.isDeleted,
    canDelete: isMine && !raw.isDeleted,
    metadata: raw.metadata,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

/** Computes exact `(upvoteDelta, downvoteDelta)` when transitioning `prev -> next`. */
export function computeVoteDeltas(
  prev: VoteValue,
  next: VoteValue,
): { upvoteDelta: number; downvoteDelta: number } {
  const upvoteDelta = (next === 1 ? 1 : 0) - (prev === 1 ? 1 : 0);
  const downvoteDelta = (next === -1 ? 1 : 0) - (prev === -1 ? 1 : 0);
  return { upvoteDelta, downvoteDelta };
}

export type ThreadsTopicStore = TopicStore<ThreadsStoreState>;

export const THREADS_STORE_SYMBOL = Symbol.for("@chathouse/threads-core/store");

/** @internal */
export function getThreadsClientStore(client: object): ThreadsTopicStore {
  const store = (client as Record<symbol, ThreadsTopicStore | undefined>)[
    THREADS_STORE_SYMBOL
  ];
  if (!store) {
    throw new Error("Invalid ThreadsClient instance.");
  }
  return store;
}
