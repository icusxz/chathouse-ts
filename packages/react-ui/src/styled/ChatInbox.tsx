import { useMemo, useState, type ReactNode } from "react";
import type {
  Conversation,
  LastMessageReceiptStatus,
  UnreadBadge,
} from "@chathouse/chat-core";
import {
  useConversations,
  useCurrentUser,
  useTyping,
} from "@chathouse/chat-react";
import { BellOffIcon, CheckCheckIcon, CheckIcon } from "../icons";

export interface ChatInboxProps {
  activeChannelId?: string | null;
  onSelectChannel: (channelId: string, conversation: Conversation) => void;
  title?: string;
  hydrateAll?: boolean;
  searchable?: boolean;
  headerAction?: ReactNode;
  emptyText?: string;
  className?: string;
  /** Color theme override. Omit or pass `"system"` to follow OS appearance automatically. */
  theme?: "light" | "dark" | "system";
}

function formatRelativeTime(epochMs: number): string {
  const diffSec = Math.floor((Date.now() - epochMs) / 1000);
  if (diffSec < 60) return "now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return new Date(epochMs).toLocaleDateString();
}

function initials(label: string): string {
  const parts = label.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

function formatInboxPreviewText(
  conv: Conversation,
  currentUserId: string | null,
): string {
  const last = conv.lastMessage;
  if (!last) return "No messages yet";
  if (last.isDeleted) return "Message deleted";

  const body =
    last.previewText ||
    (last.attachmentCount === 1
      ? "Attachment"
      : last.attachmentCount > 1
        ? `${last.attachmentCount} attachments`
        : "");

  if (!body) return "No messages yet";

  const isOwn = currentUserId !== null && last.senderId === currentUserId;
  if (isOwn && conv.channelType !== "self") {
    return `You: ${body}`;
  }
  if (!isOwn && conv.channelType === "group") {
    const senderName = last.sender?.displayName || last.senderId;
    return senderName ? `${senderName}: ${body}` : body;
  }
  return body;
}

function ChatInboxRow({
  conv,
  isActive,
  currentUserId,
  badge,
  receipt,
  onSelect,
}: {
  conv: Conversation;
  isActive: boolean;
  currentUserId: string | null;
  badge: UnreadBadge;
  receipt: LastMessageReceiptStatus;
  onSelect: () => void;
}) {
  // Subscribes ONLY to this channel's typing topic so typing updates never re-render sibling rows.
  const { typingUsers } = useTyping(conv.channelId);
  const muted = conv.mutedUntil !== null && conv.mutedUntil > Date.now();
  const tailTime = conv.lastMessage?.createdAt ?? conv.createdAt;
  const avatar = conv.otherUser?.avatarUrl ?? null;
  const isDmPeer = conv.channelType === "dm" && conv.otherUser !== null;

  const isTyping = typingUsers.length > 0;
  const typingLabel =
    conv.channelType === "group" && typingUsers.length === 1
      ? `${typingUsers[0]!.displayName || typingUsers[0]!.userId} is typing...`
      : "typing...";

  return (
    <li>
      <button
        type="button"
        className="ch-inbox-item"
        data-active={isActive ? "true" : "false"}
        onClick={onSelect}
      >
        <span className="ch-avatar">
          {avatar ? (
            <img src={avatar} alt={conv.displayTitle} />
          ) : (
            initials(conv.displayTitle)
          )}
          {isDmPeer ? (
            <span
              className="ch-presence-dot"
              data-online={conv.otherUser!.isOnline ? "true" : "false"}
              aria-label={conv.otherUser!.isOnline ? "Online" : "Offline"}
            />
          ) : null}
        </span>
        <div className="ch-inbox-meta">
          <div className="ch-inbox-row">
            <span className="ch-inbox-name">
              <span>{conv.displayTitle}</span>
              {muted ? (
                <BellOffIcon size={13} className="ch-muted-icon" />
              ) : null}
            </span>
            <span className="ch-inbox-time">
              {formatRelativeTime(tailTime)}
            </span>
          </div>
          <div className="ch-inbox-row">
            {isTyping ? (
              <span className="ch-inbox-preview ch-inbox-typing">
                <span data-ch-typing-dots="" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                <span>{typingLabel}</span>
              </span>
            ) : (
              <span className="ch-inbox-preview">
                {receipt === "read" || receipt === "delivered" ? (
                  <CheckCheckIcon
                    size={13}
                    className="ch-receipt-icon"
                    data-receipt={receipt}
                  />
                ) : receipt === "sent" ? (
                  <CheckIcon
                    size={12}
                    className="ch-receipt-icon"
                    data-receipt={receipt}
                  />
                ) : null}
                <span className="ch-inbox-preview-text">
                  {formatInboxPreviewText(conv, currentUserId)}
                </span>
              </span>
            )}
            {badge.kind === "count" ? (
              <span className="ch-badge">{badge.label}</span>
            ) : badge.kind === "dot" ? (
              <span className="ch-badge-dot" aria-label="Unread" />
            ) : null}
          </div>
        </div>
      </button>
    </li>
  );
}

/**
 * Pre-styled drop-in conversation inbox powered by `useConversations()`.
 */
export function ChatInbox({
  activeChannelId,
  onSelectChannel,
  title = "Messages",
  hydrateAll = false,
  searchable = true,
  headerAction,
  emptyText = "No conversations yet.",
  className,
  theme,
}: ChatInboxProps) {
  const {
    conversations,
    hasMore,
    isLoading,
    loadMore,
    formatBadge,
    getReceiptStatus,
  } = useConversations({ hydrateAll });
  const { userId: currentUserId } = useCurrentUser();
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter(
      (c) =>
        c.displayTitle.toLowerCase().includes(q) ||
        (c.lastMessage?.previewText.toLowerCase().includes(q) ?? false),
    );
  }, [conversations, query]);

  return (
    <aside
      className={className ? `ch-inbox ${className}` : "ch-inbox"}
      data-theme={theme === "system" ? undefined : theme}
    >
      <header className="ch-inbox-header">
        <h2 className="ch-inbox-title">{title}</h2>
        {headerAction}
      </header>

      {searchable ? (
        <div className="ch-inbox-search-wrap">
          <input
            type="search"
            className="ch-inbox-search"
            placeholder="Search conversations..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      ) : null}

      <ul className="ch-inbox-list">
        {filtered.length === 0 ? (
          <li className="ch-empty">{isLoading ? "Loading..." : emptyText}</li>
        ) : (
          filtered.map((conv) => (
            <ChatInboxRow
              key={conv.channelId}
              conv={conv}
              isActive={conv.channelId === activeChannelId}
              currentUserId={currentUserId}
              badge={formatBadge(conv)}
              receipt={getReceiptStatus(conv)}
              onSelect={() => onSelectChannel(conv.channelId, conv)}
            />
          ))
        )}

        {hasMore ? (
          <li style={{ padding: "0.5rem", textAlign: "center" }}>
            <button
              type="button"
              data-ch-btn-secondary=""
              disabled={isLoading}
              onClick={() => void loadMore()}
            >
              {isLoading ? "Loading..." : "Load more"}
            </button>
          </li>
        ) : null}
      </ul>
    </aside>
  );
}
