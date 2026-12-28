import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { Dialog, Slot } from "radix-ui";
import type {
  Comment,
  InitThreadInput,
  ThreadSortMode,
} from "@chathouse/threads-core";
import {
  useComment,
  useComments,
  useThread,
  useThreadAttachmentDownload,
  useThreadAttachmentUrl,
  useThreadsConfig,
  useVote,
} from "@chathouse/threads-react";
import {
  formatBytes,
  validateStagedFiles,
  type AttachmentInput,
  type AttachmentLimits,
  type MessageAttachment,
  type ThreadCommentMetadata,
} from "@chathouse/shared";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  DownloadIcon,
  PaperclipIcon,
} from "../icons";
import { ImageLightbox } from "./lightbox";

// ---------------------------------------------------------------------------
// Thread Context
// ---------------------------------------------------------------------------

export interface ThreadRootContextValue {
  threadId: string;
  sort: ThreadSortMode;
  setSort: (sort: ThreadSortMode) => void;
}

const ThreadRootContext = createContext<ThreadRootContextValue | null>(null);

export function useThreadRootContext(): ThreadRootContextValue {
  const ctx = useContext(ThreadRootContext);
  if (!ctx) {
    throw new Error(
      "Thread.* primitives must be rendered inside <Thread.Root>.",
    );
  }
  return ctx;
}

const ThreadCommentContext = createContext<Comment | null>(null);

export function useThreadCommentContext(): Comment {
  const comment = useContext(ThreadCommentContext);
  if (!comment) {
    throw new Error(
      "Thread.Comment* children must be rendered inside <Thread.Comment>.",
    );
  }
  return comment;
}

// ---------------------------------------------------------------------------
// Thread.Root
// ---------------------------------------------------------------------------

export interface ThreadRootPrimitiveProps extends HTMLAttributes<HTMLDivElement> {
  threadId: string;
  initialSort?: ThreadSortMode;
  autoCreate?: boolean | InitThreadInput;
  asChild?: boolean;
}

export const ThreadRootPrimitive = forwardRef<
  HTMLDivElement,
  ThreadRootPrimitiveProps
>(function ThreadRootPrimitive(
  { threadId, initialSort, autoCreate, asChild = false, children, ...rest },
  ref,
) {
  const config = useThreadsConfig();
  const { thread, isLoading } = useThread(threadId, { autoCreate });
  const [sort, setSort] = useState<ThreadSortMode>(
    initialSort ?? config?.defaultSortMode ?? "hot",
  );

  const ctxValue = useMemo<ThreadRootContextValue>(
    () => ({ threadId, sort, setSort }),
    [threadId, sort],
  );

  const Comp = asChild ? Slot.Root : "div";
  return (
    <ThreadRootContext.Provider value={ctxValue}>
      <Comp
        ref={ref}
        data-ch-thread=""
        data-thread-id={threadId}
        data-locked={thread?.isLocked ? "true" : "false"}
        data-archived={thread?.isArchived ? "true" : "false"}
        data-loading={isLoading ? "true" : "false"}
        {...rest}
      >
        {children}
      </Comp>
    </ThreadRootContext.Provider>
  );
});

// ---------------------------------------------------------------------------
// Thread.SortSelect
// ---------------------------------------------------------------------------

const SORT_LABELS: Record<ThreadSortMode, string> = {
  hot: "Hot",
  top: "Top",
  new: "Newest",
  old: "Oldest",
  controversial: "Controversial",
  mostDiscussed: "Most Discussed",
};

export interface ThreadSortSelectProps extends Omit<
  HTMLAttributes<HTMLSelectElement>,
  "onChange"
> {
  modes?: readonly ThreadSortMode[];
}

export function ThreadSortSelect({
  modes = ["hot", "top", "new", "old", "controversial", "mostDiscussed"],
  ...rest
}: ThreadSortSelectProps) {
  const { sort, setSort } = useThreadRootContext();
  return (
    <select
      aria-label="Sort comments"
      data-ch-thread-sort=""
      value={sort}
      onChange={(e) => setSort(e.target.value as ThreadSortMode)}
      {...rest}
    >
      {modes.map((m) => (
        <option key={m} value={m}>
          {SORT_LABELS[m]}
        </option>
      ))}
    </select>
  );
}

// ---------------------------------------------------------------------------
// Thread.Branch
// ---------------------------------------------------------------------------

export interface ThreadBranchRenderState {
  comments: Comment[];
  total: number;
  hasMore: boolean;
  isLoading: boolean;
  isLoadingMore: boolean;
  loadMore: () => Promise<void>;
  refresh: () => Promise<void>;
}

export interface ThreadBranchPrimitiveProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  "children"
> {
  parentId?: string | null;
  pageSize?: number;
  autoLoad?: boolean;
  children: (state: ThreadBranchRenderState) => ReactNode;
}

export function ThreadBranchPrimitive({
  parentId = null,
  pageSize = 20,
  autoLoad = true,
  children,
  ...rest
}: ThreadBranchPrimitiveProps) {
  const { threadId, sort } = useThreadRootContext();
  const branch = useComments(threadId, { parentId, sort, pageSize, autoLoad });

  return (
    <div
      data-ch-thread-branch=""
      data-parent-id={parentId ?? "root"}
      data-loading={branch.isLoading ? "true" : "false"}
      {...rest}
    >
      {children({
        comments: branch.comments,
        total: branch.total,
        hasMore: branch.hasMore,
        isLoading: branch.isLoading,
        isLoadingMore: branch.isLoadingMore,
        loadMore: branch.loadMore,
        refresh: branch.refresh,
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Thread.Comment & Attachments
// ---------------------------------------------------------------------------

export interface ThreadCommentPrimitiveProps extends HTMLAttributes<HTMLElement> {
  comment: Comment;
  asChild?: boolean;
}

export const ThreadCommentPrimitive = forwardRef<
  HTMLElement,
  ThreadCommentPrimitiveProps
>(function ThreadCommentPrimitive(
  { comment, asChild = false, children, ...rest },
  ref,
) {
  const Comp = asChild ? Slot.Root : "article";
  return (
    <ThreadCommentContext.Provider value={comment}>
      <Comp
        ref={ref as React.Ref<HTMLDivElement>}
        data-ch-comment=""
        data-comment-id={comment.id}
        data-depth={comment.depth}
        data-mine={comment.isMine ? "true" : "false"}
        data-deleted={comment.isDeleted ? "true" : "false"}
        data-pinned={comment.isPinned ? "true" : "false"}
        data-edited={comment.isEdited ? "true" : "false"}
        data-vote={String(comment.myVote)}
        {...rest}
      >
        {children}
      </Comp>
    </ThreadCommentContext.Provider>
  );
});

function useNearViewport(ref: React.RefObject<HTMLElement | null>): boolean {
  const [visible, setVisible] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  useEffect(() => {
    if (visible) return;
    const node = ref.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, visible]);
  return visible;
}

function ThreadAttachmentItem({
  attachment,
}: {
  attachment: MessageAttachment;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inView = useNearViewport(containerRef);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const { url, isLoading } = useThreadAttachmentUrl(attachment.objectKey, {
    enabled: inView && attachment.kind === "image",
  });
  const { download, isDownloading } = useThreadAttachmentDownload();

  if (attachment.kind === "image") {
    const dims = attachment.imageMetadata;
    const aspectStyle =
      dims && dims.width > 0 && dims.height > 0
        ? { aspectRatio: `${dims.width} / ${dims.height}` }
        : undefined;
    return (
      <div
        ref={containerRef}
        data-ch-attachment-image-wrap=""
        style={aspectStyle}
      >
        {url ? (
          <>
            <button
              type="button"
              data-ch-attachment-image-btn=""
              aria-label={`View image ${attachment.filename}`}
              onClick={() => setLightboxOpen(true)}
            >
              <img
                data-ch-attachment-image=""
                src={url}
                alt={attachment.filename}
                width={dims?.width}
                height={dims?.height}
                loading="lazy"
              />
            </button>
            <ImageLightbox
              open={lightboxOpen}
              onOpenChange={setLightboxOpen}
              url={url}
              filename={attachment.filename}
              sizeBytes={attachment.sizeBytes}
              isDownloading={isDownloading}
              onDownload={() =>
                void download(attachment.objectKey, attachment.filename)
              }
            />
          </>
        ) : (
          <span data-ch-attachment-loading="">
            {isLoading ? "Loading..." : attachment.filename}
          </span>
        )}
      </div>
    );
  }
  return (
    <div ref={containerRef}>
      <button
        type="button"
        data-ch-attachment-file=""
        disabled={isDownloading}
        onClick={() => void download(attachment.objectKey, attachment.filename)}
      >
        <PaperclipIcon size={14} />
        <span data-ch-attachment-filename="">{attachment.filename}</span>
        <span data-ch-attachment-size="">
          {isDownloading ? "Downloading..." : formatBytes(attachment.sizeBytes)}
        </span>
        <DownloadIcon size={13} />
      </button>
    </div>
  );
}

export function ThreadCommentAttachments(
  props: HTMLAttributes<HTMLDivElement>,
) {
  const comment = useThreadCommentContext();
  if (comment.isDeleted || comment.attachments.length === 0) return null;
  const isImageGrid =
    comment.attachments.length > 1 &&
    comment.attachments.every((a) => a.kind === "image");
  return (
    <div
      data-ch-attachments=""
      data-count={comment.attachments.length}
      data-media-grid={isImageGrid ? "true" : "false"}
      {...props}
    >
      {comment.attachments.map((att) => (
        <ThreadAttachmentItem key={att.objectKey} attachment={att} />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Thread.VoteControls
// ---------------------------------------------------------------------------

export interface ThreadVoteControlsProps extends HTMLAttributes<HTMLDivElement> {
  commentId?: string;
}

export function ThreadVoteControls({
  commentId,
  ...rest
}: ThreadVoteControlsProps) {
  const { threadId } = useThreadRootContext();
  const ctxComment = useContext(ThreadCommentContext);
  const resolvedId = commentId ?? ctxComment?.id;
  const { myVote, score, votingEnabled, downvotingEnabled, upvote, downvote } =
    useVote(threadId, resolvedId);

  if (!votingEnabled || !resolvedId) return null;

  return (
    <div data-ch-vote-controls="" data-vote={String(myVote)} {...rest}>
      <button
        type="button"
        aria-label="Upvote"
        aria-pressed={myVote === 1}
        data-ch-vote-up=""
        data-active={myVote === 1 ? "true" : "false"}
        onClick={() => void upvote()}
      >
        <ChevronUpIcon size={14} />
      </button>
      <span data-ch-vote-score="">{score}</span>
      {downvotingEnabled ? (
        <button
          type="button"
          aria-label="Downvote"
          aria-pressed={myVote === -1}
          data-ch-vote-down=""
          data-active={myVote === -1 ? "true" : "false"}
          onClick={() => void downvote()}
        >
          <ChevronDownIcon size={14} />
        </button>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Thread.Composer
// ---------------------------------------------------------------------------

export interface ThreadComposerPrimitiveProps extends Omit<
  HTMLAttributes<HTMLFormElement>,
  "onSubmit"
> {
  parentId?: string | null;
  placeholder?: string;
  submitLabel?: string;
  /** Optional custom metadata attached to the posted comment (e.g. `{ rating: "5" }`). */
  metadata?: ThreadCommentMetadata | (() => ThreadCommentMetadata | undefined);
  /** Optional extra controls rendered above the composer footer (e.g. a star rating selector). */
  extraContent?: ReactNode;
  onPosted?: (comment: Comment) => void;
  onCancel?: () => void;
  onError?: (err: unknown) => void;
}

export function ThreadComposerPrimitive({
  parentId = null,
  placeholder = "Add a comment...",
  submitLabel = "Comment",
  metadata,
  extraContent,
  onPosted,
  onCancel,
  onError,
  ...rest
}: ThreadComposerPrimitiveProps) {
  const { threadId, sort } = useThreadRootContext();
  const config = useThreadsConfig();
  const { postComment } = useComments(threadId, {
    parentId,
    sort,
    autoLoad: false,
  });
  const [body, setBody] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const limits = useMemo<AttachmentLimits | null>(
    () =>
      config
        ? {
            maxFileSizeBytes: config.fileSizeLimitBytes,
            maxAttachmentsPerItem: config.attachmentsLimitPerComment,
            allowedMimeTypes: config.attachmentTypeAllowlist,
          }
        : null,
    [config],
  );
  const maxAttachments = config?.attachmentsLimitPerComment ?? 5;
  const attachmentsDisabled = maxAttachments <= 0;
  const effectiveAccept =
    config?.attachmentTypeAllowlist && config.attachmentTypeAllowlist.length > 0
      ? config.attachmentTypeAllowlist.join(",")
      : undefined;

  const appendFiles = useCallback(
    (incoming: FileList | File[]) => {
      const arr = Array.from(incoming);
      if (arr.length === 0) return;
      const { acceptedIndexes, errors } = validateStagedFiles(
        files.length,
        arr,
        limits,
      );
      setValidationError(errors.length > 0 ? errors.join(" ") : null);
      if (acceptedIndexes.length > 0) {
        setFiles((prev) => [
          ...prev,
          ...acceptedIndexes.map((idx) => arr[idx]!),
        ]);
      }
    },
    [files.length, limits],
  );

  const handleSubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (isSubmitting) return;
      const trimmed = body.trim();
      if (!trimmed && files.length === 0) return;

      setIsSubmitting(true);
      setValidationError(null);
      try {
        const inputs: AttachmentInput[] = files.map((file) => ({ file }));
        const resolvedMeta =
          typeof metadata === "function" ? metadata() : metadata;
        const comment = await postComment({
          body: trimmed,
          files: inputs.length > 0 ? inputs : undefined,
          metadata: resolvedMeta,
        });
        setBody("");
        setFiles([]);
        onPosted?.(comment);
      } catch (err) {
        setValidationError(
          err instanceof Error ? err.message : "Failed to post comment.",
        );
        onError?.(err);
      } finally {
        setIsSubmitting(false);
      }
    },
    [body, files, isSubmitting, metadata, postComment, onPosted, onError],
  );

  return (
    <form
      data-ch-thread-composer=""
      data-submitting={isSubmitting ? "true" : "false"}
      onSubmit={handleSubmit}
      {...rest}
    >
      {extraContent}
      <textarea
        data-ch-thread-composer-input=""
        rows={3}
        value={body}
        disabled={isSubmitting}
        placeholder={placeholder}
        onChange={(e) => setBody(e.target.value)}
      />
      {validationError ? (
        <div data-ch-composer-banner="" data-banner-kind="error">
          <span>{validationError}</span>
          <button
            type="button"
            onClick={() => setValidationError(null)}
            aria-label="Dismiss error"
          >
            <CloseIcon size={13} />
          </button>
        </div>
      ) : null}
      {files.length > 0 ? (
        <div data-ch-composer-files="">
          {files.map((f, i) => (
            <span key={`${f.name}-${i}`} data-ch-composer-file-chip="">
              <span>{f.name}</span>
              <span data-ch-attachment-size="">{formatBytes(f.size)}</span>
              <button
                type="button"
                aria-label={`Remove ${f.name}`}
                onClick={() =>
                  setFiles((prev) => prev.filter((_, idx) => idx !== i))
                }
              >
                <CloseIcon size={12} />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <div data-ch-thread-composer-footer="">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={effectiveAccept}
          hidden
          onChange={(e) => {
            if (e.target.files) appendFiles(e.target.files);
            e.target.value = "";
          }}
        />
        {!attachmentsDisabled ? (
          <button
            type="button"
            data-ch-composer-attach=""
            disabled={isSubmitting || files.length >= maxAttachments}
            onClick={() => fileInputRef.current?.click()}
          >
            <PaperclipIcon size={14} />
            <span>Attach</span>
          </button>
        ) : (
          <span />
        )}
        <div data-ch-thread-composer-actions="">
          {onCancel ? (
            <button type="button" data-ch-btn-secondary="" onClick={onCancel}>
              Cancel
            </button>
          ) : null}
          <button
            type="submit"
            data-ch-btn-primary=""
            disabled={isSubmitting || (!body.trim() && files.length === 0)}
          >
            {isSubmitting ? "Posting..." : submitLabel}
          </button>
        </div>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Thread.ReportDialog
// ---------------------------------------------------------------------------

export interface ThreadReportDialogProps {
  /** Omit `commentId` to report the entire thread; provide it to report a specific comment. */
  commentId?: string;
  trigger?: ReactNode;
  overlayClassName?: string;
  contentClassName?: string;
  onReported?: () => void;
}

export function ThreadReportDialog({
  commentId,
  trigger,
  overlayClassName,
  contentClassName,
  onReported,
}: ThreadReportDialogProps) {
  const { threadId } = useThreadRootContext();
  const config = useThreadsConfig();
  const { report: reportThread } = useThread(threadId, { autoLoad: false });
  const { report: reportComment } = useComment(threadId, commentId);

  const reasons = config?.reportReasons ?? [
    "Spam",
    "Harassment",
    "Off-topic",
    "Other",
  ];
  const allowCustom = config?.allowCustomReportReason ?? true;

  const [open, setOpen] = useState(false);
  const [selectedReason, setSelectedReason] = useState(reasons[0] ?? "Spam");
  const [customReason, setCustomReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const finalReason =
      selectedReason === "__custom__" ? customReason.trim() : selectedReason;
    if (!finalReason) return;

    setSubmitting(true);
    setError(null);
    try {
      if (commentId) {
        await reportComment(finalReason);
      } else {
        await reportThread(finalReason);
      }
      setOpen(false);
      setCustomReason("");
      onReported?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit report");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild={Boolean(trigger)}>
        {trigger ?? (
          <button type="button" data-ch-report-trigger="">
            Report
          </button>
        )}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay
          data-ch-dialog-overlay=""
          className={overlayClassName}
        />
        <Dialog.Content data-ch-dialog-content="" className={contentClassName}>
          <Dialog.Title data-ch-dialog-title="">
            {commentId ? "Report comment" : "Report thread"}
          </Dialog.Title>
          <Dialog.Description data-ch-dialog-description="">
            Choose a reason for moderation review.
          </Dialog.Description>
          <form onSubmit={handleSubmit} data-ch-report-form="">
            {reasons.map((r) => (
              <label key={r} data-ch-report-option="">
                <input
                  type="radio"
                  name="report-reason"
                  value={r}
                  checked={selectedReason === r}
                  onChange={() => setSelectedReason(r)}
                />
                <span>{r}</span>
              </label>
            ))}
            {allowCustom ? (
              <label data-ch-report-option="">
                <input
                  type="radio"
                  name="report-reason"
                  value="__custom__"
                  checked={selectedReason === "__custom__"}
                  onChange={() => setSelectedReason("__custom__")}
                />
                <span>Custom reason</span>
              </label>
            ) : null}
            {allowCustom && selectedReason === "__custom__" ? (
              <textarea
                data-ch-report-custom=""
                rows={2}
                placeholder="Describe the issue..."
                value={customReason}
                onChange={(e) => setCustomReason(e.target.value)}
              />
            ) : null}
            {error ? <p data-ch-error="">{error}</p> : null}
            <div data-ch-dialog-footer="">
              <Dialog.Close asChild>
                <button type="button" data-ch-btn-secondary="">
                  Cancel
                </button>
              </Dialog.Close>
              <button
                type="submit"
                data-ch-btn-primary=""
                disabled={submitting}
              >
                {submitting ? "Submitting..." : "Submit report"}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export const Thread = {
  Root: ThreadRootPrimitive,
  SortSelect: ThreadSortSelect,
  Branch: ThreadBranchPrimitive,
  Comment: ThreadCommentPrimitive,
  CommentAttachments: ThreadCommentAttachments,
  VoteControls: ThreadVoteControls,
  Composer: ThreadComposerPrimitive,
  ReportDialog: ThreadReportDialog,
};
