import type { ReactNode } from "react";
import type { ChatMessage } from "@chathouse/chat-core";
import {
  useChannel,
  useChatClient,
  useMessageActions,
  usePresence,
} from "@chathouse/chat-react";
import { Chat, useChatRoomContext } from "../primitives/chat";
import { CollapsibleText } from "../text/CollapsibleText";
import { MarkdownText } from "../text/markdown";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  BellIcon,
  BellOffIcon,
  CheckCheckIcon,
  CheckIcon,
  MoreHorizontalIcon,
  ReplyIcon,
  SmileIcon,
} from "../icons";

export interface ChatRoomProps {
  channelId: string;
  headerActions?: ReactNode;
  /** Optional Back button callback (automatically used by `<ChatApp>` on narrow screens). */
  onBack?: () => void;
  /** Only display the Back button on narrow/mobile viewports (default `false`). */
  backButtonMobileOnly?: boolean;
  showMuteToggle?: boolean;
  /** Enable browser voice note recording when supported and permitted by app config (default `true`). */
  enableVoiceRecording?: boolean;
  /** Render message text using safe Markdown formatting (default `false`, plain text). */
  enableMarkdown?: boolean;
  /** Optional custom renderer for non-deleted message text (overrides plain-text / Markdown rendering). */
  renderMessageContent?: (message: ChatMessage) => ReactNode;
  onForwardMessage?: (message: ChatMessage) => void;
  /** Notified whenever the message list crosses the bottom scroll threshold. */
  onAtBottomChange?: (atBottom: boolean) => void;
  className?: string;
  /** Color theme override. Omit or pass `"system"` to follow OS appearance automatically. */
  theme?: "light" | "dark" | "system";
}

const MESSAGE_GROUP_WINDOW_MS = 5 * 60_000;

type MessageGroupPosition = "single" | "first" | "middle" | "last";

function initials(label: string): string {
  const parts = label.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

function StyledMessageRow({
  message,
  showSenderName,
  showAvatar,
  groupPosition,
  groupedWithPrev,
  enableMarkdown,
  renderMessageContent,
  onForward,
}: {
  message: ChatMessage;
  showSenderName: boolean;
  showAvatar: boolean;
  groupPosition: MessageGroupPosition;
  groupedWithPrev: boolean;
  enableMarkdown: boolean;
  renderMessageContent?: (msg: ChatMessage) => ReactNode;
  onForward?: (msg: ChatMessage) => void;
}) {
  const client = useChatClient();
  const { setReplyTo } = useChatRoomContext();
  const { retry, discard } = useMessageActions(message.channelId);

  const isActionable =
    !message.isDeleted &&
    message.status !== "sending" &&
    message.status !== "uploading";
  const senderLabel = message.sender?.displayName || message.senderId;
  const senderAvatar = message.sender?.avatarUrl ?? null;

  return (
    <Chat.Message
      message={message}
      className="ch-message"
      data-group-position={groupPosition}
      data-grouped-prev={groupedWithPrev ? "true" : "false"}
    >
      {!message.isMine && showSenderName ? (
        <span className="ch-message-sender">{senderLabel}</span>
      ) : null}

      <div className="ch-message-bubble-row">
        {!message.isMine ? (
          showAvatar ? (
            <span className="ch-message-avatar" aria-hidden="true">
              {senderAvatar ? (
                <img src={senderAvatar} alt={senderLabel} />
              ) : (
                initials(senderLabel)
              )}
            </span>
          ) : (
            <span className="ch-message-avatar-spacer" aria-hidden="true" />
          )
        ) : null}

        <div className="ch-message-bubble">
          {message.forwardedFrom && !message.isDeleted ? (
            <div className="ch-message-forwarded">Forwarded</div>
          ) : null}
          <Chat.MessageReplyPreview />
          {message.isDeleted ? (
            <span>Message deleted</span>
          ) : (
            <>
              {message.content ? (
                <CollapsibleText rawText={message.content} variant="chat">
                  {renderMessageContent ? (
                    renderMessageContent(message)
                  ) : enableMarkdown ? (
                    <MarkdownText text={message.content} />
                  ) : (
                    <div>{message.content}</div>
                  )}
                </CollapsibleText>
              ) : null}
              <Chat.MessageAttachments />
            </>
          )}
        </div>

        {!message.isDeleted ? (
          <div className="ch-message-tools" data-ch-message-tools="">
            {isActionable ? (
              <button
                type="button"
                className="ch-icon-btn ch-message-tool-desktop"
                aria-label="Reply"
                onClick={() => setReplyTo(message)}
              >
                <ReplyIcon size={14} />
              </button>
            ) : null}
            <Chat.ReactionPicker
              trigger={
                <button
                  type="button"
                  className="ch-icon-btn ch-message-tool-desktop"
                  aria-label="Add reaction"
                >
                  <SmileIcon size={14} />
                </button>
              }
            />
            <Chat.MessageActions
              onForward={onForward}
              trigger={
                <button
                  type="button"
                  className="ch-icon-btn ch-message-tool-menu"
                  aria-label="Message actions"
                >
                  <MoreHorizontalIcon size={14} />
                </button>
              }
            />
          </div>
        ) : null}
      </div>

      {message.reactions.length > 0 ? (
        <div className="ch-reactions-bar">
          {message.reactions.map((r) => (
            <button
              key={r.emoji}
              type="button"
              className="ch-reaction-pill"
              data-reacted={r.reactedByMe ? "true" : "false"}
              onClick={() =>
                void client.toggleReaction(
                  message.channelId,
                  message.id,
                  r.emoji,
                )
              }
            >
              <span>{r.emoji}</span>
              <span>{r.count}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="ch-message-meta">
        <span>
          {new Date(message.createdAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })}
        </span>
        {message.editedAt ? <span>(edited)</span> : null}
        {message.isMine ? (
          message.status === "uploading" ? (
            <span>
              Uploading {Math.round((message.uploadProgress ?? 0) * 100)}%
            </span>
          ) : message.status === "sending" ? (
            <span>Sending...</span>
          ) : message.status === "failed" ? (
            <span className="ch-status-failed">Failed</span>
          ) : message.status === "read" || message.status === "delivered" ? (
            <CheckCheckIcon
              size={13}
              className="ch-receipt-icon"
              data-receipt={message.status}
              aria-label={message.status === "read" ? "Read" : "Delivered"}
            />
          ) : (
            <CheckIcon
              size={12}
              className="ch-receipt-icon"
              data-receipt="sent"
              aria-label="Sent"
            />
          )
        ) : null}
        {message.status === "failed" && message.clientMsgId ? (
          <>
            <button
              type="button"
              className="ch-link-btn"
              onClick={() => void retry(message.clientMsgId!)}
            >
              Retry
            </button>
            <button
              type="button"
              className="ch-link-btn"
              onClick={() => discard(message.clientMsgId!)}
            >
              Discard
            </button>
          </>
        ) : null}
      </div>
    </Chat.Message>
  );
}

function JumpToLatestPill() {
  const { isAtBottom, unseenBelowCount, scrollToBottom } = useChatRoomContext();
  if (isAtBottom) return null;

  return (
    <button
      type="button"
      className="ch-jump-bottom-btn"
      onClick={() => scrollToBottom("smooth")}
    >
      <ArrowDownIcon size={13} />
      <span>
        {unseenBelowCount > 0
          ? `${unseenBelowCount} new message${unseenBelowCount === 1 ? "" : "s"}`
          : "Jump to latest"}
      </span>
    </button>
  );
}

/**
 * Pre-styled drop-in chat room built on `@chathouse/react-ui/primitives`.
 */
export function ChatRoom({
  channelId,
  headerActions,
  onBack,
  backButtonMobileOnly = false,
  showMuteToggle = true,
  enableVoiceRecording = true,
  enableMarkdown = false,
  renderMessageContent,
  onForwardMessage,
  onAtBottomChange,
  className,
  theme,
}: ChatRoomProps) {
  const { channel, isMuted, mute, unmute } = useChannel(channelId, {
    mode: "manual",
  });
  const { onlineCount } = usePresence(channelId);
  const roomTitle = channel?.displayTitle || `Channel ${channelId}`;
  const isDmPeer = channel?.channelType === "dm" && channel.otherUser !== null;
  const headerAvatar = channel?.otherUser?.avatarUrl ?? null;
  const isOnline = isDmPeer
    ? Boolean(channel?.otherUser?.isOnline)
    : onlineCount > 0;

  return (
    <Chat.Room
      channelId={channelId}
      onAtBottomChange={onAtBottomChange}
      className={className ? `ch-room ${className}` : "ch-room"}
      data-theme={theme === "system" ? undefined : theme}
    >
      <header className="ch-room-header">
        <div className="ch-room-header-left">
          {onBack ? (
            <button
              type="button"
              className={
                backButtonMobileOnly
                  ? "ch-room-back ch-room-back-mobile"
                  : "ch-room-back"
              }
              aria-label="Back to conversations"
              onClick={onBack}
            >
              <ArrowLeftIcon size={16} />
            </button>
          ) : null}
          {channel ? (
            <span className="ch-avatar ch-room-avatar">
              {headerAvatar ? (
                <img src={headerAvatar} alt={roomTitle} />
              ) : (
                initials(roomTitle)
              )}
              {isDmPeer ? (
                <span
                  className="ch-presence-dot"
                  data-online={channel.otherUser!.isOnline ? "true" : "false"}
                  aria-label={channel.otherUser!.isOnline ? "Online" : "Offline"}
                />
              ) : null}
            </span>
          ) : null}
          <div className="ch-room-header-info">
            <h3 className="ch-room-title">{roomTitle}</h3>
            <div
              className="ch-room-subtitle"
              data-online={isOnline ? "true" : "false"}
            >
              {channel?.channelType === "dm"
                ? channel.otherUser?.isOnline
                  ? "Online"
                  : "Offline"
                : onlineCount > 0
                  ? `${onlineCount} online`
                  : channel?.channelType === "self"
                    ? "Personal notes"
                    : "Group conversation"}
            </div>
          </div>
        </div>
        <div style={{ display: "flex", gap: "0.4rem", alignItems: "center" }}>
          {showMuteToggle ? (
            <button
              type="button"
              className="ch-icon-btn"
              onClick={() => void (isMuted ? unmute() : mute("8h"))}
            >
              {isMuted ? (
                <>
                  <BellOffIcon size={13} />
                  <span>Unmute</span>
                </>
              ) : (
                <>
                  <BellIcon size={13} />
                  <span>Mute</span>
                </>
              )}
            </button>
          ) : null}
          {headerActions}
        </div>
      </header>

      <Chat.ConnectionBanner className="ch-connection-banner" />

      <div className="ch-message-list-wrap">
        <Chat.MessageList className="ch-message-list">
          {({
            messages,
            hasOlder,
            isLoading,
            isLoadingOlder,
            error,
            loadOlder,
            refresh,
          }) => (
            <>
              {hasOlder ? (
                <div style={{ textAlign: "center", paddingBottom: "0.5rem" }}>
                  <button
                    type="button"
                    data-ch-btn-secondary=""
                    disabled={isLoadingOlder}
                    onClick={() => void loadOlder()}
                  >
                    {isLoadingOlder
                      ? "Loading older..."
                      : "Load older messages"}
                  </button>
                </div>
              ) : null}
              {error && messages.length === 0 ? (
                <div
                  className="ch-empty"
                  style={{ flexDirection: "column", gap: "0.5rem" }}
                >
                  <span>{error.message || "Failed to load messages."}</span>
                  <button
                    type="button"
                    data-ch-btn-secondary=""
                    onClick={() => void refresh()}
                  >
                    Retry
                  </button>
                </div>
              ) : isLoading && messages.length === 0 ? (
                <div className="ch-empty">Loading messages...</div>
              ) : messages.length === 0 ? (
                <div className="ch-empty">No messages yet. Say hello!</div>
              ) : (
                messages.map((m, idx) => {
                  const prev = idx > 0 ? (messages[idx - 1] ?? null) : null;
                  const next =
                    idx < messages.length - 1
                      ? (messages[idx + 1] ?? null)
                      : null;
                  const sameAsPrev =
                    prev !== null &&
                    prev.senderId === m.senderId &&
                    Math.abs(m.createdAt - prev.createdAt) <=
                      MESSAGE_GROUP_WINDOW_MS;
                  const sameAsNext =
                    next !== null &&
                    next.senderId === m.senderId &&
                    Math.abs(next.createdAt - m.createdAt) <=
                      MESSAGE_GROUP_WINDOW_MS;
                  const groupPosition: MessageGroupPosition =
                    sameAsPrev && sameAsNext
                      ? "middle"
                      : sameAsPrev
                        ? "last"
                        : sameAsNext
                          ? "first"
                          : "single";
                  const showSenderName =
                    channel?.channelType === "group" && !sameAsPrev;
                  const showAvatar = !sameAsNext;
                  return (
                    <StyledMessageRow
                      key={m.clientMsgId ?? m.id}
                      message={m}
                      showSenderName={showSenderName}
                      showAvatar={showAvatar}
                      groupPosition={groupPosition}
                      groupedWithPrev={sameAsPrev}
                      enableMarkdown={enableMarkdown}
                      renderMessageContent={renderMessageContent}
                      onForward={onForwardMessage}
                    />
                  );
                })
              )}
              <Chat.ReadObserver />
            </>
          )}
        </Chat.MessageList>
        <JumpToLatestPill />
      </div>

      <Chat.TypingIndicator />
      <Chat.Composer enableVoiceRecording={enableVoiceRecording} />
    </Chat.Room>
  );
}
