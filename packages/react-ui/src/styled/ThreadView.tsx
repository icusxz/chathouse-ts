import { useState, type ReactNode } from "react";
import type {
  Comment,
  InitThreadInput,
  Thread as ThreadModel,
  ThreadSortMode,
} from "@chathouse/threads-core";
import type { ThreadCommentMetadata } from "@chathouse/shared";
import { useComment, useThread } from "@chathouse/threads-react";
import { Thread } from "../primitives/threads";
import { CollapsibleText } from "../text/CollapsibleText";
import { MarkdownText } from "../text/markdown";
import { PinIcon } from "../icons";

export interface ThreadViewProps {
  threadId: string;
  initialSort?: ThreadSortMode;
  autoCreate?: boolean | InitThreadInput;
  pageSize?: number;
  /** Optional extra content rendered below the thread header (e.g. a rating summary bar). */
  renderHeaderExtra?: (thread: ThreadModel | null) => ReactNode;
  /** Optional inline badge rendered next to each comment's author name (e.g. Verified Buyer / Seller). */
  renderCommentBadge?: (comment: Comment) => ReactNode;
  /** Optional custom metadata row rendered above each comment's body (e.g. star rating). */
  renderCommentMeta?: (comment: Comment) => ReactNode;
  /** Render comment text using safe Markdown formatting (default `false`, plain text). */
  enableMarkdown?: boolean;
  /** Optional custom renderer for non-deleted comment body (overrides plain-text / Markdown rendering). */
  renderCommentBody?: (comment: Comment) => ReactNode;
  /** Placeholder text for the root comment composer. */
  composerPlaceholder?: string;
  /** Submit label for the root comment composer. */
  composerSubmitLabel?: string;
  /** Custom metadata attached to newly posted root comments (or callback returning current values). */
  composerMetadata?:
    ThreadCommentMetadata | (() => ThreadCommentMetadata | undefined);
  /** Optional controls rendered inside the root composer (e.g. a star rating selector). */
  renderComposerExtra?: () => ReactNode;
  className?: string;
  /** Color theme override. Omit or pass `"system"` to follow OS appearance automatically. */
  theme?: "light" | "dark" | "system";
}

function StyledCommentNode({
  comment,
  pageSize,
  enableMarkdown,
  renderCommentBadge,
  renderCommentMeta,
  renderCommentBody,
}: {
  comment: Comment;
  pageSize: number;
  enableMarkdown: boolean;
  renderCommentBadge?: (comment: Comment) => ReactNode;
  renderCommentMeta?: (comment: Comment) => ReactNode;
  renderCommentBody?: (comment: Comment) => ReactNode;
}) {
  const { edit, remove } = useComment(comment.threadId, comment.id);
  const [replyOpen, setReplyOpen] = useState(false);
  const [repliesExpanded, setRepliesExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(comment.body);

  return (
    <Thread.Comment comment={comment} className="ch-comment">
      <div className="ch-comment-header">
        <span className="ch-comment-author">
          {comment.author?.displayName || comment.authorId}
        </span>
        {renderCommentBadge ? renderCommentBadge(comment) : null}
        {comment.isPinned ? (
          <span className="ch-pinned-badge">
            <PinIcon size={11} />
            <span>Pinned</span>
          </span>
        ) : null}
        <span className="ch-comment-time">
          {new Date(comment.createdAt).toLocaleString()}
          {comment.isEdited ? " (edited)" : ""}
        </span>
      </div>

      {!comment.isDeleted && renderCommentMeta
        ? renderCommentMeta(comment)
        : null}

      {editing ? (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!editText.trim()) return;
            await edit({ body: editText });
            setEditing(false);
          }}
          style={{ display: "flex", flexDirection: "column", gap: "0.4rem" }}
        >
          <textarea
            data-ch-thread-composer-input=""
            rows={2}
            value={editText}
            onChange={(e) => setEditText(e.target.value)}
          />
          <div style={{ display: "flex", gap: "0.4rem" }}>
            <button type="submit" data-ch-btn-primary="">
              Save
            </button>
            <button
              type="button"
              data-ch-btn-secondary=""
              onClick={() => setEditing(false)}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="ch-comment-body">
          {comment.isDeleted ? (
            <span className="ch-comment-deleted">Comment deleted</span>
          ) : (
            <CollapsibleText rawText={comment.body} variant="thread">
              {renderCommentBody ? (
                renderCommentBody(comment)
              ) : enableMarkdown ? (
                <MarkdownText text={comment.body} />
              ) : (
                comment.body
              )}
            </CollapsibleText>
          )}
        </div>
      )}

      <Thread.CommentAttachments />

      {!comment.isDeleted ? (
        <div className="ch-comment-actions">
          <Thread.VoteControls commentId={comment.id} />
          {comment.canReply ? (
            <button
              type="button"
              className="ch-link-btn"
              onClick={() => setReplyOpen((v) => !v)}
            >
              Reply
            </button>
          ) : null}
          {comment.canEdit ? (
            <button
              type="button"
              className="ch-link-btn"
              onClick={() => {
                setEditText(comment.body);
                setEditing(true);
              }}
            >
              Edit
            </button>
          ) : null}
          {comment.canDelete ? (
            <button
              type="button"
              className="ch-link-btn"
              onClick={() => void remove()}
            >
              Delete
            </button>
          ) : null}
          <Thread.ReportDialog
            commentId={comment.id}
            trigger={
              <button type="button" className="ch-link-btn">
                Report
              </button>
            }
          />
        </div>
      ) : null}

      {replyOpen ? (
        <div style={{ marginTop: "0.4rem" }}>
          <Thread.Composer
            parentId={comment.id}
            placeholder="Write a reply..."
            submitLabel="Reply"
            onCancel={() => setReplyOpen(false)}
            onPosted={() => {
              setReplyOpen(false);
              setRepliesExpanded(true);
            }}
          />
        </div>
      ) : null}

      {comment.replyCount > 0 ? (
        <div>
          <button
            type="button"
            className="ch-link-btn"
            onClick={() => setRepliesExpanded((v) => !v)}
          >
            {repliesExpanded
              ? "Hide replies"
              : `View ${comment.replyCount} repl${comment.replyCount === 1 ? "y" : "ies"}`}
          </button>
          {repliesExpanded ? (
            <div className="ch-comment-children">
              <Thread.Branch parentId={comment.id} pageSize={pageSize}>
                {({
                  comments,
                  hasMore,
                  isLoading,
                  isLoadingMore,
                  loadMore,
                }) => (
                  <>
                    {isLoading && comments.length === 0 ? (
                      <div className="ch-empty">Loading replies...</div>
                    ) : (
                      comments.map((child) => (
                        <StyledCommentNode
                          key={child.id}
                          comment={child}
                          pageSize={pageSize}
                          enableMarkdown={enableMarkdown}
                          renderCommentBadge={renderCommentBadge}
                          renderCommentMeta={renderCommentMeta}
                          renderCommentBody={renderCommentBody}
                        />
                      ))
                    )}
                    {hasMore ? (
                      <button
                        type="button"
                        className="ch-link-btn"
                        disabled={isLoadingMore}
                        onClick={() => void loadMore()}
                      >
                        {isLoadingMore ? "Loading..." : "Load more replies"}
                      </button>
                    ) : null}
                  </>
                )}
              </Thread.Branch>
            </div>
          ) : null}
        </div>
      ) : null}
    </Thread.Comment>
  );
}

function ThreadHeader({
  threadId,
  renderHeaderExtra,
}: {
  threadId: string;
  renderHeaderExtra?: (thread: ThreadModel | null) => ReactNode;
}) {
  const { thread } = useThread(threadId, { autoLoad: false });
  return (
    <>
      <header className="ch-thread-header">
        <div>
          <h3 className="ch-thread-title">
            {thread?.title || "Discussion"}{" "}
            {thread ? (
              <span className="ch-room-subtitle">({thread.commentCount})</span>
            ) : null}
          </h3>
          {thread?.subtitle ? (
            <div className="ch-room-subtitle">{thread.subtitle}</div>
          ) : null}
        </div>
        <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
          <Thread.SortSelect />
          <Thread.ReportDialog
            trigger={
              <button type="button" className="ch-link-btn">
                Report
              </button>
            }
          />
        </div>
      </header>
      {renderHeaderExtra ? renderHeaderExtra(thread) : null}
    </>
  );
}

/**
 * Pre-styled drop-in threaded discussion view built on `@chathouse/react-ui/primitives`.
 */
export function ThreadView({
  threadId,
  initialSort,
  autoCreate,
  pageSize = 20,
  renderHeaderExtra,
  renderCommentBadge,
  renderCommentMeta,
  enableMarkdown = false,
  renderCommentBody,
  composerPlaceholder,
  composerSubmitLabel,
  composerMetadata,
  renderComposerExtra,
  className,
  theme,
}: ThreadViewProps) {
  return (
    <Thread.Root
      threadId={threadId}
      initialSort={initialSort}
      autoCreate={autoCreate}
      className={className ? `ch-thread ${className}` : "ch-thread"}
      data-theme={theme === "system" ? undefined : theme}
    >
      <ThreadHeader threadId={threadId} renderHeaderExtra={renderHeaderExtra} />
      <Thread.Composer
        placeholder={composerPlaceholder}
        submitLabel={composerSubmitLabel}
        metadata={composerMetadata}
        extraContent={renderComposerExtra?.()}
      />
      <Thread.Branch parentId={null} pageSize={pageSize}>
        {({ comments, hasMore, isLoading, isLoadingMore, loadMore }) => (
          <>
            {isLoading && comments.length === 0 ? (
              <div className="ch-empty">Loading comments...</div>
            ) : comments.length === 0 ? (
              <div className="ch-empty">
                No comments yet. Start the discussion!
              </div>
            ) : (
              comments.map((c) => (
                <StyledCommentNode
                  key={c.id}
                  comment={c}
                  pageSize={pageSize}
                  enableMarkdown={enableMarkdown}
                  renderCommentBadge={renderCommentBadge}
                  renderCommentMeta={renderCommentMeta}
                  renderCommentBody={renderCommentBody}
                />
              ))
            )}
            {hasMore ? (
              <div style={{ textAlign: "center" }}>
                <button
                  type="button"
                  data-ch-btn-secondary=""
                  disabled={isLoadingMore}
                  onClick={() => void loadMore()}
                >
                  {isLoadingMore ? "Loading..." : "Load more comments"}
                </button>
              </div>
            ) : null}
          </>
        )}
      </Thread.Branch>
    </Thread.Root>
  );
}
