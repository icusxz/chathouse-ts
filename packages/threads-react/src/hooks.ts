import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChatHouseError,
  type AttachmentInput,
  type CompletedUploadBatch,
  type ThreadUserMetadata,
  type UploadProgress,
} from "@chathouse/shared";
import type {
  Comment,
  EditCommentInput,
  InitThreadInput,
  PostCommentInput,
  ReportResponse,
  Thread,
  ThreadsClientConfig,
  ThreadSortMode,
  ThreadUser,
  VoteValue,
} from "@chathouse/threads-core";
import {
  createEmptyBranch,
  getThreadsClientStore,
  makeBranchKey,
  selectEnrichedComment,
  THREADS_TOPICS,
} from "@chathouse/threads-core/internal";

const EMPTY_BRANCH = Object.freeze(createEmptyBranch("", null, "hot"));
import { useThreadsClient } from "./context";
import { useTopicSelector } from "./use-selector";

// ---------------------------------------------------------------------------
// Config & User
// ---------------------------------------------------------------------------

export function useThreadsConfig(): ThreadsClientConfig | null {
  const client = useThreadsClient();
  return useTopicSelector(
    getThreadsClientStore(client),
    [THREADS_TOPICS.config],
    (s) => s.config,
    Object.is,
  );
}

export interface UseThreadsUserResult {
  user: ThreadUser | null;
  userId: string | null;
  refresh: () => Promise<ThreadUser>;
  updateProfile: (input: {
    displayName?: string | null;
    avatarUrl?: string | null;
    metadata?: ThreadUserMetadata;
  }) => Promise<ThreadUser>;
}

export function useThreadsUser(): UseThreadsUserResult {
  const client = useThreadsClient();
  const slice = useTopicSelector(
    getThreadsClientStore(client),
    [THREADS_TOPICS.currentUser],
    (s) => ({
      user: s.currentUser,
      userId: s.currentUserId,
    }),
  );

  const refresh = useCallback(() => client.loadCurrentUser(), [client]);
  const updateProfile = useCallback(
    (input: {
      displayName?: string | null;
      avatarUrl?: string | null;
      metadata?: ThreadUserMetadata;
    }) => client.updateProfile(input),
    [client],
  );

  return { user: slice.user, userId: slice.userId, refresh, updateProfile };
}

// ---------------------------------------------------------------------------
// Thread
// ---------------------------------------------------------------------------

export interface UseThreadOptions {
  /** Automatically fetch the thread on mount if missing (default `true`). */
  autoLoad?: boolean;
  /** Automatically create the thread if it does not exist yet. */
  autoCreate?: boolean | InitThreadInput;
}

export interface UseThreadResult {
  thread: Thread | null;
  isLoading: boolean;
  error: ChatHouseError | null;
  refresh: () => Promise<Thread>;
  init: (input?: InitThreadInput) => Promise<Thread>;
  ensure: (input?: InitThreadInput) => Promise<Thread>;
  report: (reason: string) => Promise<ReportResponse>;
}

export function useThread(
  threadId: string | null | undefined,
  options?: UseThreadOptions,
): UseThreadResult {
  const client = useThreadsClient();
  const autoLoad = options?.autoLoad ?? true;
  const autoCreateRef = useRef(options?.autoCreate);
  autoCreateRef.current = options?.autoCreate;

  const [error, setError] = useState<ChatHouseError | null>(null);
  const attemptedIdRef = useRef<string | null>(null);

  const slice = useTopicSelector(
    getThreadsClientStore(client),
    threadId ? [THREADS_TOPICS.thread(threadId)] : [],
    (s) => ({
      thread: threadId ? (s.threadsById[threadId] ?? null) : null,
      isLoading: threadId ? Boolean(s.threadLoadingById[threadId]) : false,
    }),
  );

  useEffect(() => {
    if (!threadId || !autoLoad) return;
    if (attemptedIdRef.current === threadId) return;
    const state = getThreadsClientStore(client).getState();
    if (state.threadsById[threadId] || state.threadLoadingById[threadId])
      return;

    attemptedIdRef.current = threadId;
    setError(null);
    const ac = autoCreateRef.current;
    const task = ac
      ? client.ensureThread(threadId, typeof ac === "object" ? ac : undefined)
      : client.getThread(threadId);

    void task.catch((err) => {
      setError(
        err instanceof ChatHouseError
          ? err
          : new ChatHouseError({
              code: "INTERNAL_ERROR",
              message: "Failed to load thread",
              cause: err,
            }),
      );
    });
  }, [client, threadId, autoLoad]);

  const refresh = useCallback(async () => {
    if (!threadId) throw new Error("No threadId provided");
    setError(null);
    try {
      return await client.getThread(threadId);
    } catch (err) {
      const wrapped =
        err instanceof ChatHouseError
          ? err
          : new ChatHouseError({
              code: "INTERNAL_ERROR",
              message: "Failed to load thread",
              cause: err,
            });
      setError(wrapped);
      throw wrapped;
    }
  }, [client, threadId]);

  const init = useCallback(
    (input?: InitThreadInput) => {
      if (!threadId) return Promise.reject(new Error("No threadId provided"));
      return client.initThread(threadId, input);
    },
    [client, threadId],
  );

  const ensure = useCallback(
    (input?: InitThreadInput) => {
      if (!threadId) return Promise.reject(new Error("No threadId provided"));
      return client.ensureThread(threadId, input);
    },
    [client, threadId],
  );

  const report = useCallback(
    (reason: string) => {
      if (!threadId) return Promise.reject(new Error("No threadId provided"));
      return client.reportThread(threadId, reason);
    },
    [client, threadId],
  );

  return {
    thread: slice.thread,
    isLoading: slice.isLoading,
    error,
    refresh,
    init,
    ensure,
    report,
  };
}

// ---------------------------------------------------------------------------
// Comments Branch
// ---------------------------------------------------------------------------

export interface UseCommentsOptions {
  parentId?: string | null;
  sort?: ThreadSortMode;
  pageSize?: number;
  autoLoad?: boolean;
}

export interface UseCommentsResult {
  comments: Comment[];
  total: number;
  hasMore: boolean;
  sort: ThreadSortMode;
  setSort: (next: ThreadSortMode) => void;
  isLoading: boolean;
  isLoadingMore: boolean;
  initialized: boolean;
  error: ChatHouseError | null;
  loadMore: () => Promise<void>;
  refresh: () => Promise<void>;
  postComment: (input: Omit<PostCommentInput, "parentId">) => Promise<Comment>;
}

export function useComments(
  threadId: string | null | undefined,
  options?: UseCommentsOptions,
): UseCommentsResult {
  const client = useThreadsClient();
  const config = useThreadsConfig();
  const parentId = options?.parentId ?? null;
  const pageSize = options?.pageSize ?? 20;
  const autoLoad = options?.autoLoad ?? true;

  const [localSort, setLocalSort] = useState<ThreadSortMode | null>(
    options?.sort ?? null,
  );
  const sort: ThreadSortMode =
    options?.sort ?? localSort ?? config?.defaultSortMode ?? "hot";
  const [error, setError] = useState<ChatHouseError | null>(null);
  const attemptedBranchRef = useRef<string | null>(null);

  const bKey = threadId ? makeBranchKey(threadId, parentId, sort) : null;

  const slice = useTopicSelector(
    getThreadsClientStore(client),
    bKey && threadId
      ? [
          THREADS_TOPICS.branch(bKey),
          THREADS_TOPICS.thread(threadId),
          THREADS_TOPICS.config,
        ]
      : [],
    (s) => {
      if (!bKey || !threadId) {
        return {
          branch: EMPTY_BRANCH,
          stateRef: s,
        };
      }
      return {
        branch: s.branchesByKey[bKey] ?? EMPTY_BRANCH,
        stateRef: s,
      };
    },
    (a, b) => a.branch === b.branch && a.stateRef === b.stateRef,
  );

  // Also subscribe to individual comments in this branch so edits/votes/deletes update cleanly.
  const commentTopics = useMemo(
    () => slice.branch.commentIds.map((id) => THREADS_TOPICS.comment(id)),
    [slice.branch.commentIds],
  );
  const latestState = useTopicSelector(
    getThreadsClientStore(client),
    commentTopics,
    (s) => s,
    Object.is,
  );

  useEffect(() => {
    if (!threadId || !bKey || !autoLoad) return;
    if (attemptedBranchRef.current === bKey) return;
    if (slice.branch.initialized || slice.branch.isLoading) return;
    attemptedBranchRef.current = bKey;
    setError(null);
    void client
      .fetchComments(threadId, {
        parentId,
        sort,
        offset: 0,
        limit: pageSize,
        append: false,
      })
      .catch((err) => {
        setError(
          err instanceof ChatHouseError
            ? err
            : new ChatHouseError({
                code: "INTERNAL_ERROR",
                message: "Failed to load comments",
                cause: err,
              }),
        );
      });
  }, [
    client,
    threadId,
    bKey,
    parentId,
    sort,
    pageSize,
    autoLoad,
    slice.branch.initialized,
    slice.branch.isLoading,
  ]);

  const comments = useMemo(() => {
    const out: Comment[] = [];
    for (const id of slice.branch.commentIds) {
      const raw = latestState.commentsById[id];
      if (raw) out.push(selectEnrichedComment(latestState, raw));
    }
    return out;
  }, [slice.branch.commentIds, latestState]);

  const loadMore = useCallback(async () => {
    if (!threadId || !bKey) return;
    const cur = getThreadsClientStore(client).getState().branchesByKey[bKey];
    if (!cur || !cur.hasMore || cur.isLoadingMore) return;
    await client.fetchComments(threadId, {
      parentId,
      sort,
      offset: cur.offset,
      limit: pageSize,
      append: true,
    });
  }, [client, threadId, bKey, parentId, sort, pageSize]);

  const refresh = useCallback(async () => {
    if (!threadId) return;
    setError(null);
    await client.fetchComments(threadId, {
      parentId,
      sort,
      offset: 0,
      limit: pageSize,
      append: false,
    });
  }, [client, threadId, parentId, sort, pageSize]);

  const postComment = useCallback(
    (input: Omit<PostCommentInput, "parentId">) => {
      if (!threadId) return Promise.reject(new Error("No threadId provided"));
      return client.postComment(threadId, { ...input, parentId });
    },
    [client, threadId, parentId],
  );

  const setSort = useCallback((next: ThreadSortMode) => {
    setLocalSort(next);
  }, []);

  return {
    comments,
    total: slice.branch.total,
    hasMore: slice.branch.hasMore,
    sort,
    setSort,
    isLoading: slice.branch.isLoading,
    isLoadingMore: slice.branch.isLoadingMore,
    initialized: slice.branch.initialized,
    error,
    loadMore,
    refresh,
    postComment,
  };
}

// ---------------------------------------------------------------------------
// Single Comment & Voting
// ---------------------------------------------------------------------------

export interface UseCommentResult {
  comment: Comment | null;
  edit: (input: EditCommentInput) => Promise<Comment>;
  remove: () => Promise<void>;
  reply: (input: Omit<PostCommentInput, "parentId">) => Promise<Comment>;
  report: (reason: string) => Promise<ReportResponse>;
}

export function useComment(
  threadId: string | null | undefined,
  commentId: string | null | undefined,
): UseCommentResult {
  const client = useThreadsClient();
  const comment = useTopicSelector(
    getThreadsClientStore(client),
    commentId
      ? [THREADS_TOPICS.comment(commentId), THREADS_TOPICS.vote(commentId)]
      : [],
    (s) => {
      if (!commentId) return null;
      const raw = s.commentsById[commentId];
      return raw ? selectEnrichedComment(s, raw) : null;
    },
  );

  const edit = useCallback(
    (input: EditCommentInput) => {
      if (!threadId || !commentId)
        return Promise.reject(new Error("Missing threadId/commentId"));
      return client.editComment(threadId, commentId, input);
    },
    [client, threadId, commentId],
  );

  const remove = useCallback(() => {
    if (!threadId || !commentId)
      return Promise.reject(new Error("Missing threadId/commentId"));
    return client.deleteComment(threadId, commentId);
  }, [client, threadId, commentId]);

  const reply = useCallback(
    (input: Omit<PostCommentInput, "parentId">) => {
      if (!threadId || !commentId)
        return Promise.reject(new Error("Missing threadId/commentId"));
      return client.postComment(threadId, { ...input, parentId: commentId });
    },
    [client, threadId, commentId],
  );

  const report = useCallback(
    (reason: string) => {
      if (!threadId || !commentId)
        return Promise.reject(new Error("Missing threadId/commentId"));
      return client.reportComment(threadId, commentId, reason);
    },
    [client, threadId, commentId],
  );

  return { comment, edit, remove, reply, report };
}

export interface UseVoteResult {
  myVote: VoteValue;
  upvotes: number;
  downvotes: number;
  score: number;
  votingEnabled: boolean;
  downvotingEnabled: boolean;
  upvote: () => Promise<VoteValue>;
  downvote: () => Promise<VoteValue>;
  retract: () => Promise<void>;
  castVote: (vote: VoteValue) => Promise<void>;
}

export function useVote(
  threadId: string | null | undefined,
  commentId: string | null | undefined,
): UseVoteResult {
  const client = useThreadsClient();
  const slice = useTopicSelector(
    getThreadsClientStore(client),
    commentId
      ? [
          THREADS_TOPICS.vote(commentId),
          THREADS_TOPICS.comment(commentId),
          THREADS_TOPICS.config,
        ]
      : [],
    (s) => {
      const raw = commentId ? s.commentsById[commentId] : undefined;
      return {
        myVote: (commentId ? s.myVotesByCommentId[commentId] : 0) ?? 0,
        upvotes: raw?.upvotes ?? 0,
        downvotes: raw?.downvotes ?? 0,
        votingEnabled: s.config?.votingEnabled ?? true,
        downvotingEnabled: s.config?.downvotingEnabled ?? true,
      };
    },
  );

  const upvote = useCallback(() => {
    if (!threadId || !commentId) return Promise.resolve(0 as VoteValue);
    return client.toggleVote(threadId, commentId, 1);
  }, [client, threadId, commentId]);

  const downvote = useCallback(() => {
    if (!threadId || !commentId) return Promise.resolve(0 as VoteValue);
    return client.toggleVote(threadId, commentId, -1);
  }, [client, threadId, commentId]);

  const retract = useCallback(() => {
    if (!threadId || !commentId) return Promise.resolve();
    return client.castVote(threadId, commentId, 0);
  }, [client, threadId, commentId]);

  const castVote = useCallback(
    (vote: VoteValue) => {
      if (!threadId || !commentId) return Promise.resolve();
      return client.castVote(threadId, commentId, vote);
    },
    [client, threadId, commentId],
  );

  return {
    myVote: slice.myVote,
    upvotes: slice.upvotes,
    downvotes: slice.downvotes,
    score: slice.upvotes - slice.downvotes,
    votingEnabled: slice.votingEnabled,
    downvotingEnabled: slice.downvotingEnabled,
    upvote,
    downvote,
    retract,
    castVote,
  };
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

export interface UseThreadAttachmentUploaderResult {
  upload: (files: readonly AttachmentInput[]) => Promise<CompletedUploadBatch>;
  cancel: () => void;
  progress: UploadProgress | null;
  isUploading: boolean;
  error: ChatHouseError | null;
}

export function useThreadAttachmentUploader(
  threadId: string | null | undefined,
): UseThreadAttachmentUploaderResult {
  const client = useThreadsClient();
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
      if (!threadId) {
        throw new ChatHouseError({
          code: "VALIDATION_ERROR",
          message: "Cannot upload attachments without a threadId.",
        });
      }
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setIsUploading(true);
      setError(null);
      setProgress(null);

      try {
        return await client.uploadAttachments(threadId, files, {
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
        if (abortRef.current === ctrl) abortRef.current = null;
      }
    },
    [client, threadId],
  );

  return { upload, cancel, progress, isUploading, error };
}

export interface UseThreadAttachmentUrlOptions {
  /** Set `false` to defer fetching until visible/needed (default `true`). */
  enabled?: boolean;
}

export interface UseThreadAttachmentUrlResult {
  url: string | null;
  isLoading: boolean;
  error: ChatHouseError | null;
}

export function useThreadAttachmentUrl(
  objectKey: string | null | undefined,
  options?: UseThreadAttachmentUrlOptions,
): UseThreadAttachmentUrlResult {
  const client = useThreadsClient();
  const enabled = options?.enabled ?? true;
  const [state, setState] = useState<UseThreadAttachmentUrlResult>({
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
    setState({ url: null, isLoading: true, error: null });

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

export interface UseThreadAttachmentDownloadResult {
  download: (objectKey: string, filename: string) => Promise<void>;
  isDownloading: boolean;
  error: ChatHouseError | null;
}

export function useThreadAttachmentDownload(): UseThreadAttachmentDownloadResult {
  const client = useThreadsClient();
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
