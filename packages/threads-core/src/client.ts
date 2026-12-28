import {
  ChatHouseError,
  type AttachmentInput,
  type CompletedUploadBatch,
  type Logger,
  type PlatformAdapter,
  type ResolvedSignedUrl,
  type ThreadUserMetadata,
  type UploadProgress,
} from "@chathouse/shared";
import {
  BlobCache,
  createDefaultPlatformAdapter,
  createLogger,
  executeDirectUploadBatch,
  HttpClient,
  SessionManager,
  TopicStore,
  type UploadNegotiateResponse,
} from "@chathouse/shared/internal";
import {
  computeVoteDeltas,
  createEmptyBranch,
  createInitialThreadsState,
  makeBranchKey,
  normalizeWireComment,
  normalizeWireThread,
  selectEnrichedComment,
  THREADS_STORE_SYMBOL,
  THREADS_TOPICS,
  type ThreadsStoreState,
  type ThreadsTopicStore,
  type WireCommentNode,
  type WireThreadResponse,
} from "./store";
import type {
  Comment,
  EditCommentInput,
  InitThreadInput,
  PostCommentInput,
  ReportResponse,
  Thread,
  ThreadsClientBehaviorOptions,
  ThreadsClientConfig,
  ThreadsClientInspectSnapshot,
  ThreadsClientOptions,
  ThreadsDomainEventMap,
  ThreadSortMode,
  ThreadUser,
  VoteValue,
} from "./types";
import { VoteHydrationBatcher } from "./vote-batcher";

type EventListenerMap = {
  [K in keyof ThreadsDomainEventMap]: Set<
    (payload: ThreadsDomainEventMap[K]) => void
  >;
};

interface WireAppConfigResponse {
  appId: string;
  maxDepth: number;
  maxCommentBodyBytes: number;
  fileSizeLimitBytes: number;
  attachmentsLimitPerComment: number;
  attachmentTypeAllowlist: string[] | null;
  votingEnabled: boolean;
  downvotingEnabled: boolean;
  threadCreationEnabled: boolean;
  defaultSortMode: ThreadSortMode;
  reportReasons: string[] | null;
  allowCustomReportReason: boolean;
}

interface WireCommentsListResponse {
  comments: WireCommentNode[];
  users: Record<string, ThreadUser>;
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

interface VoteQueueState {
  inFlight: boolean;
  confirmedVote: VoteValue;
  desiredVote: VoteValue;
  waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>;
}

/**
 * Framework-agnostic client for ChatHouse Cloud Threads.
 *
 * Handles threads, nested comments, sorting, optimistic voting,
 * attachments, and content reporting.
 */
export class ThreadsClient {
  private readonly store: ThreadsTopicStore;
  private readonly session: SessionManager;
  private readonly http: HttpClient;
  private readonly blobs: BlobCache;

  private readonly platform: PlatformAdapter;
  private readonly logger: Logger;
  private readonly behavior: Required<ThreadsClientBehaviorOptions>;
  private readonly voteBatcher: VoteHydrationBatcher;
  private readonly voteQueues = new Map<string, VoteQueueState>();

  private readonly listeners: EventListenerMap = {
    "thread:loaded": new Set(),
    "comment:posted": new Set(),
    "comment:edited": new Set(),
    "comment:deleted": new Set(),
    "vote:updated": new Set(),
    error: new Set(),
  };

  private destroyed = false;

  constructor(options: ThreadsClientOptions) {
    this.platform = createDefaultPlatformAdapter(options.platform);
    this.logger = createLogger("chathouse:threads", options.logger);
    this.behavior = {
      autoBootstrap: options.options?.autoBootstrap ?? true,
      autoHydrateVotes: options.options?.autoHydrateVotes ?? true,
      voteHydrationBatchWindowMs:
        options.options?.voteHydrationBatchWindowMs ?? 10,
    };

    this.store = new TopicStore<ThreadsStoreState>(
      createInitialThreadsState(options.userId),
    );
    Object.defineProperty(this, THREADS_STORE_SYMBOL, {
      value: this.store,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    this.session = new SessionManager({
      service: "threads",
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

    this.voteBatcher = new VoteHydrationBatcher(
      {
        fetchMyVotes: async (threadId, commentIds) => {
          const resp = await this.http.get<{ votes: Record<string, number> }>(
            `/v1/threads/${encodeURIComponent(threadId)}/votes/mine`,
            { query: { commentIds: commentIds.join(",") } },
          );
          const out: Record<string, VoteValue> = {};
          for (const [cid, val] of Object.entries(resp.votes ?? {})) {
            out[cid] = val === 1 ? 1 : val === -1 ? -1 : 0;
          }
          return out;
        },
        onHydrated: (_threadId, commentIds, votes) => {
          const topics = commentIds.flatMap((cid) => [
            THREADS_TOPICS.vote(cid),
            THREADS_TOPICS.comment(cid),
          ]);
          this.store.update(topics, (s) => {
            const myVotesByCommentId = { ...s.myVotesByCommentId };
            for (const cid of commentIds) {
              // Do not overwrite an actively queued optimistic vote!
              if (this.voteQueues.get(cid)?.inFlight) continue;
              myVotesByCommentId[cid] = votes[cid] ?? 0;
            }
            return { ...s, myVotesByCommentId };
          });
        },
        onError: (err) => {
          this.logger.warn("Batch vote hydration failed", {
            error: String(err),
          });
        },
      },
      this.behavior.voteHydrationBatchWindowMs,
    );

    if (this.behavior.autoBootstrap) {
      void Promise.all([
        this.loadConfig().catch((err) =>
          this.logger.warn("Threads config bootstrap failed", {
            error: String(err),
          }),
        ),
        this.loadCurrentUser().catch((err) =>
          this.logger.warn("Threads user bootstrap failed", {
            error: String(err),
          }),
        ),
      ]);
    }
  }

  // ---------------------------------------------------------------------------
  // Events & Lifecycle
  // ---------------------------------------------------------------------------

  on<K extends keyof ThreadsDomainEventMap>(
    event: K,
    listener: (payload: ThreadsDomainEventMap[K]) => void,
  ): () => void {
    const set = this.listeners[event];
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  inspect(): ThreadsClientInspectSnapshot {
    const s = this.store.getState();
    return {
      currentUserId: s.currentUserId,
      threadCount: Object.keys(s.threadsById).length,
      commentCount: Object.keys(s.commentsById).length,
      branchCount: Object.keys(s.branchesByKey).length,
      hydratedVoteCount: this.voteBatcher.hydratedCount(),
      blobCacheEntries: this.blobs.size(),
    };
  }

  /** Subscribes to any state update on this client (useful for Vanilla JS / Vue / Svelte / Solid). */
  subscribe(listener: () => void): () => void {
    return this.store.subscribeAll(listener);
  }

  /** Returns the loaded Threads app configuration, or `null` if not yet fetched. */
  getConfig(): ThreadsClientConfig | null {
    return this.store.getState().config;
  }

  /** Returns the authenticated Threads user profile, or `null` if not yet loaded. */
  getCurrentUser(): ThreadUser | null {
    return this.store.getState().currentUser;
  }

  /** Returns a cached thread snapshot by ID, or `null` if not yet fetched. */
  getCachedThread(threadId: string): Thread | null {
    return this.store.getState().threadsById[threadId] ?? null;
  }

  /** Returns enriched loaded comments for a `(threadId, parentId, sort)` branch. */
  getComments(
    threadId: string,
    options?: { parentId?: string | null; sort?: ThreadSortMode },
  ): Comment[] {
    const s = this.store.getState();
    const sort = options?.sort ?? s.config?.defaultSortMode ?? "hot";
    const key = makeBranchKey(threadId, options?.parentId ?? null, sort);
    const branch = s.branchesByKey[key];
    if (!branch) return [];
    const out: Comment[] = [];
    for (const id of branch.commentIds) {
      const raw = s.commentsById[id];
      if (raw) out.push(selectEnrichedComment(s, raw));
    }
    return out;
  }

  async logout(): Promise<void> {
    this.voteBatcher.destroy();
    const abortErr = new ChatHouseError({
      code: "ABORTED",
      message: "User logged out",
    });
    for (const queue of this.voteQueues.values()) {
      const waiters = queue.waiters.splice(0, queue.waiters.length);
      for (const w of waiters) w.reject(abortErr);
    }
    this.voteQueues.clear();
    this.blobs.clear();
    await this.session.reset();
    this.store.update("*", () => createInitialThreadsState());
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.voteBatcher.destroy();
    this.voteQueues.clear();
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

  async loadConfig(): Promise<ThreadsClientConfig> {
    const raw = await this.http.get<WireAppConfigResponse>("/v1/app");
    const config: ThreadsClientConfig = {
      ...raw,
      attachmentTypeAllowlist: Array.isArray(raw.attachmentTypeAllowlist)
        ? raw.attachmentTypeAllowlist
        : [],
    };
    this.store.update([THREADS_TOPICS.config], (s) => ({ ...s, config }));
    return config;
  }

  async loadCurrentUser(): Promise<ThreadUser> {
    const user = await this.http.get<ThreadUser>("/v1/users/me");
    this.store.update([THREADS_TOPICS.currentUser], (s) => ({
      ...s,
      currentUser: user,
      currentUserId: user.id,
      usersById: { ...s.usersById, [user.id]: user },
    }));
    return user;
  }

  async updateProfile(input: {
    displayName?: string | null;
    avatarUrl?: string | null;
    metadata?: ThreadUserMetadata;
  }): Promise<ThreadUser> {
    const user = await this.http.patch<ThreadUser>("/v1/users/me", input);
    this.store.update([THREADS_TOPICS.currentUser], (s) => ({
      ...s,
      currentUser: user,
      currentUserId: user.id,
      usersById: { ...s.usersById, [user.id]: user },
    }));
    return user;
  }

  // ---------------------------------------------------------------------------
  // Threads
  // ---------------------------------------------------------------------------

  async getThread(threadId: string): Promise<Thread> {
    this.store.update([THREADS_TOPICS.thread(threadId)], (s) => ({
      ...s,
      threadLoadingById: { ...s.threadLoadingById, [threadId]: true },
    }));
    try {
      const raw = await this.http.get<WireThreadResponse>(
        `/v1/threads/${encodeURIComponent(threadId)}`,
      );
      const thread = normalizeWireThread(raw);
      this.store.update([THREADS_TOPICS.thread(threadId)], (s) => ({
        ...s,
        threadsById: { ...s.threadsById, [threadId]: thread },
        threadLoadingById: { ...s.threadLoadingById, [threadId]: false },
      }));
      this.emit("thread:loaded", { thread });
      return thread;
    } catch (err) {
      this.store.update([THREADS_TOPICS.thread(threadId)], (s) => ({
        ...s,
        threadLoadingById: { ...s.threadLoadingById, [threadId]: false },
      }));
      throw err;
    }
  }

  async initThread(threadId: string, input?: InitThreadInput): Promise<Thread> {
    let uploadToken = input?.preuploaded?.uploadToken;
    let attachedObjectKeys = input?.preuploaded?.objectKeys ?? [];

    if (input?.files && input.files.length > 0) {
      const batch = await this.uploadAttachments(threadId, input.files, {
        onProgress: input.onUploadProgress,
        signal: input.signal,
      });
      uploadToken = batch.uploadToken;
      attachedObjectKeys = batch.objectKeys;
    }

    const raw = await this.http.put<WireThreadResponse>(
      `/v1/threads/${encodeURIComponent(threadId)}`,
      {
        ...(input?.title !== undefined ? { title: input.title } : {}),
        ...(input?.subtitle !== undefined ? { subtitle: input.subtitle } : {}),
        ...(input?.body !== undefined ? { body: input.body } : {}),
        ...(uploadToken ? { uploadToken } : {}),
        ...(attachedObjectKeys.length > 0 ? { attachedObjectKeys } : {}),
        ...(input?.metadata !== undefined ? { metadata: input.metadata } : {}),
      },
    );
    const thread = normalizeWireThread(raw);
    this.store.update([THREADS_TOPICS.thread(threadId)], (s) => ({
      ...s,
      threadsById: { ...s.threadsById, [threadId]: thread },
      threadLoadingById: { ...s.threadLoadingById, [threadId]: false },
    }));
    this.emit("thread:loaded", { thread });
    return thread;
  }

  /** Fetches the thread if it exists, or creates it automatically. */
  async ensureThread(
    threadId: string,
    initInput?: InitThreadInput,
  ): Promise<Thread> {
    try {
      return await this.getThread(threadId);
    } catch (err) {
      if (err instanceof ChatHouseError && err.code === "NOT_FOUND") {
        return this.initThread(threadId, initInput);
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Comments
  // ---------------------------------------------------------------------------

  async fetchComments(
    threadId: string,
    options?: {
      parentId?: string | null;
      sort?: ThreadSortMode;
      offset?: number;
      limit?: number;
      append?: boolean;
    },
  ): Promise<{ comments: Comment[]; total: number; hasMore: boolean }> {
    const parentId = options?.parentId ?? null;
    const sort =
      options?.sort ?? this.store.getState().config?.defaultSortMode ?? "hot";
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? 20;
    const append = options?.append ?? offset > 0;
    const key = makeBranchKey(threadId, parentId, sort);

    this.store.update([THREADS_TOPICS.branch(key)], (s) => {
      const prev =
        s.branchesByKey[key] ?? createEmptyBranch(threadId, parentId, sort);
      return {
        ...s,
        branchesByKey: {
          ...s.branchesByKey,
          [key]: {
            ...prev,
            isLoading: !append ? true : prev.isLoading,
            isLoadingMore: append ? true : prev.isLoadingMore,
          },
        },
      };
    });

    try {
      const resp = await this.http.get<WireCommentsListResponse>(
        `/v1/threads/${encodeURIComponent(threadId)}/comments`,
        {
          query: {
            parentId: parentId ?? undefined,
            sort,
            offset,
            limit,
          },
        },
      );

      const normalized = resp.comments.map((c) =>
        normalizeWireComment(threadId, c),
      );
      const commentIds = normalized.map((c) => c.id);

      const topics = [
        THREADS_TOPICS.branch(key),
        ...commentIds.map((cid) => THREADS_TOPICS.comment(cid)),
      ];

      this.store.update(topics, (s) => {
        const commentsById = { ...s.commentsById };
        for (const c of normalized) {
          commentsById[c.id] = c;
        }
        const usersById = { ...s.usersById, ...resp.users };
        const prev =
          s.branchesByKey[key] ?? createEmptyBranch(threadId, parentId, sort);
        const mergedIds = append
          ? [
              ...prev.commentIds,
              ...commentIds.filter((id) => !prev.commentIds.includes(id)),
            ]
          : commentIds;

        return {
          ...s,
          commentsById,
          usersById,
          branchesByKey: {
            ...s.branchesByKey,
            [key]: {
              threadId,
              parentId,
              sort,
              commentIds: mergedIds,
              total: resp.total,
              offset: resp.offset + normalized.length,
              limit: resp.limit,
              hasMore: resp.hasMore,
              isLoading: false,
              isLoadingMore: false,
              initialized: true,
            },
          },
        };
      });

      if (this.behavior.autoHydrateVotes && commentIds.length > 0) {
        this.voteBatcher.schedule(threadId, commentIds);
      }

      const state = this.store.getState();
      return {
        comments: normalized.map((raw) => selectEnrichedComment(state, raw)),
        total: resp.total,
        hasMore: resp.hasMore,
      };
    } catch (err) {
      this.store.update([THREADS_TOPICS.branch(key)], (s) => {
        const prev = s.branchesByKey[key];
        if (!prev) return s;
        return {
          ...s,
          branchesByKey: {
            ...s.branchesByKey,
            [key]: { ...prev, isLoading: false, isLoadingMore: false },
          },
        };
      });
      throw err;
    }
  }

  /** Resolves the current user's vote status for the specified comment IDs. */
  hydrateMyVotes(threadId: string, commentIds: readonly string[]): void {
    this.voteBatcher.schedule(threadId, commentIds);
  }

  async postComment(
    threadId: string,
    input: PostCommentInput,
  ): Promise<Comment> {
    const body = (input.body ?? "").trim();
    const hasFiles = Boolean(input.files && input.files.length > 0);
    const hasPreuploaded = Boolean(
      input.preuploaded && input.preuploaded.objectKeys.length > 0,
    );

    if (!body && !hasFiles && !hasPreuploaded) {
      throw new ChatHouseError({
        code: "VALIDATION_ERROR",
        message:
          "Comment must contain non-empty text or at least one attachment.",
      });
    }

    let uploadToken = input.preuploaded?.uploadToken;
    let attachedObjectKeys = input.preuploaded?.objectKeys ?? [];

    if (hasFiles && input.files) {
      const batch = await this.uploadAttachments(threadId, input.files, {
        onProgress: input.onUploadProgress,
        signal: input.signal,
      });
      uploadToken = batch.uploadToken;
      attachedObjectKeys = batch.objectKeys;
    }

    const rawWire = await this.http.post<WireCommentNode>(
      `/v1/threads/${encodeURIComponent(threadId)}/comments`,
      {
        ...(input.parentId ? { parentId: input.parentId } : {}),
        body,
        ...(uploadToken ? { uploadToken } : {}),
        ...(attachedObjectKeys.length > 0 ? { attachedObjectKeys } : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      },
    );

    const record = normalizeWireComment(threadId, rawWire);
    const parentId = record.parentId;
    const affectedBranches: string[] = [];

    this.store.update(
      [
        THREADS_TOPICS.thread(threadId),
        THREADS_TOPICS.comment(record.id),
        ...(parentId ? [THREADS_TOPICS.comment(parentId)] : []),
      ],
      (s) => {
        const commentsById = { ...s.commentsById, [record.id]: record };
        if (parentId && commentsById[parentId]) {
          commentsById[parentId] = {
            ...commentsById[parentId]!,
            replyCount: commentsById[parentId]!.replyCount + 1,
          };
        }

        const threadsById = { ...s.threadsById };
        if (threadsById[threadId]) {
          threadsById[threadId] = {
            ...threadsById[threadId]!,
            commentCount: threadsById[threadId]!.commentCount + 1,
          };
        }

        const branchesByKey = { ...s.branchesByKey };
        for (const [bKey, slice] of Object.entries(branchesByKey)) {
          if (slice.threadId === threadId && slice.parentId === parentId) {
            affectedBranches.push(bKey);
            if (!slice.commentIds.includes(record.id)) {
              const nextIds =
                slice.sort === "old"
                  ? [...slice.commentIds, record.id]
                  : [record.id, ...slice.commentIds];
              branchesByKey[bKey] = {
                ...slice,
                commentIds: nextIds,
                total: slice.total + 1,
              };
            }
          }
        }

        return { ...s, commentsById, threadsById, branchesByKey };
      },
    );

    if (affectedBranches.length > 0) {
      this.store.update(
        affectedBranches.map((k) => THREADS_TOPICS.branch(k)),
        (s) => s,
      );
    }

    const enriched = selectEnrichedComment(this.store.getState(), record);
    this.emit("comment:posted", { threadId, comment: enriched });
    return enriched;
  }

  async editComment(
    threadId: string,
    commentId: string,
    input: EditCommentInput,
  ): Promise<Comment> {
    const previous = this.store.getState().commentsById[commentId];

    if (previous) {
      this.store.update([THREADS_TOPICS.comment(commentId)], (s) => ({
        ...s,
        commentsById: {
          ...s.commentsById,
          [commentId]: {
            ...previous,
            ...(input.body !== undefined ? { body: input.body.trim() } : {}),
            ...(input.metadata !== undefined
              ? { metadata: input.metadata }
              : {}),
            isEdited: true,
          },
        },
      }));
    }

    try {
      const updatedWire = await this.http.patch<WireCommentNode>(
        `/v1/threads/${encodeURIComponent(threadId)}/comments/${encodeURIComponent(commentId)}`,
        input,
      );
      const record = normalizeWireComment(threadId, updatedWire);
      this.store.update([THREADS_TOPICS.comment(commentId)], (s) => ({
        ...s,
        commentsById: { ...s.commentsById, [commentId]: record },
      }));
      const enriched = selectEnrichedComment(this.store.getState(), record);
      this.emit("comment:edited", { threadId, comment: enriched });
      return enriched;
    } catch (err) {
      if (previous) {
        this.store.update([THREADS_TOPICS.comment(commentId)], (s) => ({
          ...s,
          commentsById: { ...s.commentsById, [commentId]: previous },
        }));
      }
      throw err;
    }
  }

  async deleteComment(threadId: string, commentId: string): Promise<void> {
    const previous = this.store.getState().commentsById[commentId];

    if (previous) {
      this.store.update([THREADS_TOPICS.comment(commentId)], (s) => ({
        ...s,
        commentsById: {
          ...s.commentsById,
          [commentId]: {
            ...previous,
            body: "",
            attachments: [],
            isDeleted: true,
            isPinned: false,
          },
        },
      }));
    }

    try {
      await this.http.delete(
        `/v1/threads/${encodeURIComponent(threadId)}/comments/${encodeURIComponent(commentId)}`,
      );
      this.emit("comment:deleted", { threadId, commentId });
    } catch (err) {
      if (previous) {
        this.store.update([THREADS_TOPICS.comment(commentId)], (s) => ({
          ...s,
          commentsById: { ...s.commentsById, [commentId]: previous },
        }));
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Coalesced Optimistic Voting
  // ---------------------------------------------------------------------------

  async castVote(
    threadId: string,
    commentId: string,
    vote: VoteValue,
  ): Promise<void> {
    const config = this.store.getState().config;
    if (config && !config.votingEnabled) {
      throw new ChatHouseError({
        code: "AUTH_FORBIDDEN",
        message: "Voting is disabled for this app.",
      });
    }
    if (config && vote === -1 && !config.downvotingEnabled) {
      throw new ChatHouseError({
        code: "AUTH_FORBIDDEN",
        message: "Downvoting is disabled for this app.",
      });
    }

    this.voteBatcher.markKnown(commentId);

    const currentVote: VoteValue =
      this.store.getState().myVotesByCommentId[commentId] ?? 0;
    let queue = this.voteQueues.get(commentId);
    if (!queue) {
      queue = {
        inFlight: false,
        confirmedVote: currentVote,
        desiredVote: vote,
        waiters: [],
      };
      this.voteQueues.set(commentId, queue);
    } else {
      queue.desiredVote = vote;
    }

    // Apply optimistic delta immediately so UI responds in 0ms.
    if (currentVote !== vote) {
      this.applyOptimisticVoteDelta(commentId, currentVote, vote);
    }

    return new Promise<void>((resolve, reject) => {
      queue!.waiters.push({ resolve, reject });
      if (!queue!.inFlight) {
        void this.drainVoteQueue(threadId, commentId, queue!);
      }
    });
  }

  async toggleVote(
    threadId: string,
    commentId: string,
    direction: 1 | -1,
  ): Promise<VoteValue> {
    const current: VoteValue =
      this.store.getState().myVotesByCommentId[commentId] ?? 0;
    const next: VoteValue = current === direction ? 0 : direction;
    await this.castVote(threadId, commentId, next);
    return next;
  }

  // ---------------------------------------------------------------------------
  // Reports & Attachments
  // ---------------------------------------------------------------------------

  async reportThread(
    threadId: string,
    reason: string,
  ): Promise<ReportResponse> {
    return this.http.post<ReportResponse>(
      `/v1/threads/${encodeURIComponent(threadId)}/reports`,
      { reason },
    );
  }

  async reportComment(
    threadId: string,
    commentId: string,
    reason: string,
  ): Promise<ReportResponse> {
    return this.http.post<ReportResponse>(
      `/v1/threads/${encodeURIComponent(threadId)}/comments/${encodeURIComponent(commentId)}/reports`,
      { reason },
    );
  }

  async uploadAttachments(
    threadId: string,
    files: readonly AttachmentInput[],
    options?: {
      onProgress?: (progress: UploadProgress) => void;
      signal?: AbortSignal;
    },
  ): Promise<CompletedUploadBatch> {
    const config = this.store.getState().config;
    const batch = await executeDirectUploadBatch({
      inputs: files,
      limits: config
        ? {
            maxFileSizeBytes: config.fileSizeLimitBytes,
            maxAttachmentsPerItem: config.attachmentsLimitPerComment,
            allowedMimeTypes: config.attachmentTypeAllowlist,
          }
        : undefined,
      negotiate: (proposals) =>
        this.http.post<UploadNegotiateResponse>(
          `/v1/threads/${encodeURIComponent(threadId)}/uploads/batch`,
          { files: proposals },
        ),
      platform: this.platform,
      onProgress: options?.onProgress,
      onBlobUploaded: (objectKey, blob) => {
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

  async getAttachmentDownloadUrl(
    objectKey: string,
    signal?: AbortSignal,
  ): Promise<ResolvedSignedUrl> {
    return this.blobs.getDownloadUrl(objectKey, signal);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private applyOptimisticVoteDelta(
    commentId: string,
    fromVote: VoteValue,
    toVote: VoteValue,
  ): void {
    const { upvoteDelta, downvoteDelta } = computeVoteDeltas(fromVote, toVote);
    this.store.update(
      [THREADS_TOPICS.comment(commentId), THREADS_TOPICS.vote(commentId)],
      (s) => {
        const comment = s.commentsById[commentId];
        return {
          ...s,
          myVotesByCommentId: {
            ...s.myVotesByCommentId,
            [commentId]: toVote,
          },
          commentsById: comment
            ? {
                ...s.commentsById,
                [commentId]: {
                  ...comment,
                  upvotes: Math.max(0, comment.upvotes + upvoteDelta),
                  downvotes: Math.max(0, comment.downvotes + downvoteDelta),
                },
              }
            : s.commentsById,
        };
      },
    );
  }

  private async drainVoteQueue(
    threadId: string,
    commentId: string,
    queue: VoteQueueState,
  ): Promise<void> {
    queue.inFlight = true;
    try {
      while (true) {
        const targetVote = queue.desiredVote;
        if (targetVote === queue.confirmedVote) {
          const waiters = queue.waiters.splice(0, queue.waiters.length);
          for (const w of waiters) w.resolve();
          break;
        }

        const batchWaiters = queue.waiters.splice(0, queue.waiters.length);
        try {
          await this.http.post(
            `/v1/threads/${encodeURIComponent(threadId)}/comments/${encodeURIComponent(commentId)}/votes`,
            { vote: targetVote },
          );
          if (this.voteQueues.get(commentId) !== queue) {
            const abortErr = new ChatHouseError({
              code: "ABORTED",
              message: "User logged out",
            });
            for (const w of batchWaiters) w.reject(abortErr);
            break;
          }
          queue.confirmedVote = targetVote;
          this.emit("vote:updated", { threadId, commentId, vote: targetVote });
          for (const w of batchWaiters) w.resolve();
        } catch (err) {
          if (this.voteQueues.get(commentId) !== queue) {
            const abortErr = new ChatHouseError({
              code: "ABORTED",
              message: "User logged out",
            });
            for (const w of batchWaiters) w.reject(abortErr);
            break;
          }
          // Roll back local store from whatever optimistic state is shown back to confirmedVote.
          const displayed: VoteValue =
            this.store.getState().myVotesByCommentId[commentId] ?? 0;
          if (displayed !== queue.confirmedVote) {
            this.applyOptimisticVoteDelta(
              commentId,
              displayed,
              queue.confirmedVote,
            );
          }
          queue.desiredVote = queue.confirmedVote;
          const wrapped =
            err instanceof ChatHouseError
              ? err
              : new ChatHouseError({
                  code: "INTERNAL_ERROR",
                  message: "Vote request failed",
                  cause: err,
                });
          this.emit("error", { error: wrapped });
          for (const w of batchWaiters) w.reject(wrapped);
          const remaining = queue.waiters.splice(0, queue.waiters.length);
          for (const w of remaining) w.reject(wrapped);
          break;
        }
      }
    } finally {
      queue.inFlight = false;
      if (
        this.voteQueues.get(commentId) === queue &&
        queue.waiters.length === 0
      ) {
        this.voteQueues.delete(commentId);
      }
    }
  }

  private emit<K extends keyof ThreadsDomainEventMap>(
    event: K,
    payload: ThreadsDomainEventMap[K],
  ): void {
    for (const listener of this.listeners[event]) {
      try {
        listener(payload);
      } catch (err) {
        this.logger.warn(`ThreadsClient listener error on '${event}'`, {
          error: String(err),
        });
      }
    }
  }
}

export function createThreadsClient(
  options: ThreadsClientOptions,
): ThreadsClient {
  return new ThreadsClient(options);
}
