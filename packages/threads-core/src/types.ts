import type {
  AttachmentInput,
  ChatHouseError,
  Logger,
  LogLevel,
  MessageAttachment,
  PlatformAdapter,
  SessionConfig,
  ThreadCommentMetadata,
  ThreadMetadata,
  ThreadUserMetadata,
  UploadProgress,
} from "@chathouse/shared";

export type ThreadSortMode =
  "hot" | "top" | "new" | "old" | "controversial" | "mostDiscussed";

export type VoteValue = 1 | -1 | 0;

/** Effective app capabilities and limits configured for your Threads app. */
export interface ThreadsClientConfig {
  appId: string;
  maxDepth: number;
  maxCommentBodyBytes: number;
  fileSizeLimitBytes: number;
  attachmentsLimitPerComment: number;
  attachmentTypeAllowlist: string[];
  votingEnabled: boolean;
  downvotingEnabled: boolean;
  threadCreationEnabled: boolean;
  defaultSortMode: ThreadSortMode;
  reportReasons: string[] | null;
  allowCustomReportReason: boolean;
}

export interface ThreadUser {
  id: string;
  displayName: string | null;
  avatarUrl: string | null;
  metadata: ThreadUserMetadata;
}

export interface Thread {
  id: string;
  title: string | null;
  subtitle: string | null;
  body: string | null;
  isLocked: boolean;
  isArchived: boolean;
  maxDepth: number;
  commentCount: number;
  attachments: MessageAttachment[];
  metadata: ThreadMetadata;
  createdAt: string;
  updatedAt: string;
}

export interface Comment {
  id: string;
  threadId: string;
  parentId: string | null;
  depth: number;
  authorId: string;
  author: ThreadUser | null;
  body: string;
  attachments: MessageAttachment[];
  upvotes: number;
  downvotes: number;
  score: number;
  replyCount: number;
  isPinned: boolean;
  isEdited: boolean;
  isDeleted: boolean;
  isMine: boolean;
  myVote: VoteValue;
  canReply: boolean;
  canEdit: boolean;
  canDelete: boolean;
  metadata: ThreadCommentMetadata;
  createdAt: string;
  updatedAt: string;
}

export interface InitThreadInput {
  title?: string;
  subtitle?: string;
  body?: string;
  files?: readonly AttachmentInput[];
  preuploaded?: {
    uploadToken: string;
    objectKeys: string[];
  };
  metadata?: ThreadMetadata;
  onUploadProgress?: (progress: UploadProgress) => void;
  signal?: AbortSignal;
}

export interface PostCommentInput {
  body?: string;
  parentId?: string | null;
  files?: readonly AttachmentInput[];
  preuploaded?: {
    uploadToken: string;
    objectKeys: string[];
  };
  metadata?: ThreadCommentMetadata;
  onUploadProgress?: (progress: UploadProgress) => void;
  signal?: AbortSignal;
}

export interface EditCommentInput {
  body?: string;
  metadata?: ThreadCommentMetadata;
}

export interface ReportResponse {
  reportId: string;
  threadId: string;
  commentId: string | null;
  reporterId: string;
  reason: string;
  createdAt: string;
  updatedAt: string;
}

export interface ThreadsClientBehaviorOptions {
  /** Automatically load app config and current user profile on client creation (default `true`). */
  autoBootstrap?: boolean;
  /** Automatically resolve the current user's votes for loaded comments (default `true`). */
  autoHydrateVotes?: boolean;
  /** Debounce window (ms) for grouping visible comment vote lookups (default `10`). */
  voteHydrationBatchWindowMs?: number;
}

export interface ThreadsClientOptions {
  baseUrl: string;
  session: SessionConfig;
  userId?: string;
  options?: ThreadsClientBehaviorOptions;
  platform?: Partial<PlatformAdapter>;
  logger?: LogLevel | Logger;
}

export interface ThreadsDomainEventMap {
  "thread:loaded": { thread: Thread };
  "comment:posted": { threadId: string; comment: Comment };
  "comment:edited": { threadId: string; comment: Comment };
  "comment:deleted": { threadId: string; commentId: string };
  "vote:updated": { threadId: string; commentId: string; vote: VoteValue };
  error: { error: ChatHouseError };
}

export interface ThreadsClientInspectSnapshot {
  currentUserId: string | null;
  threadCount: number;
  commentCount: number;
  branchCount: number;
  hydratedVoteCount: number;
  blobCacheEntries: number;
}
