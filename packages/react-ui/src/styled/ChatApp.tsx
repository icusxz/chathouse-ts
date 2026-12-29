import { useState, type ReactNode } from "react";
import type { ChatMessage, Conversation } from "@chathouse/chat-core";
import { ChatInbox } from "./ChatInbox";
import { ChatRoom } from "./ChatRoom";

export interface ChatAppProps {
  /** Controlled active channel ID. Omit to manage selection internally via `initialChannelId`. */
  channelId?: string | null;
  /** Called whenever a channel is selected or cleared (e.g. mobile Back button). */
  onSelectChannel?: (
    channelId: string | null,
    conversation?: Conversation,
  ) => void;
  /** Initial channel ID when uncontrolled. */
  initialChannelId?: string | null;
  hydrateAll?: boolean;
  /** Custom title for the inbox header (default `"Messages"`). */
  inboxTitle?: string;
  /** Optional action element rendered on the right of the inbox header (e.g. "+ New" button). */
  inboxHeaderAction?: ReactNode;
  /** Optional actions rendered on the right of the active room header. */
  roomHeaderActions?: ReactNode;
  /** Show built-in mute/unmute toggle in the room header (default `true`). */
  showMuteToggle?: boolean;
  /** Enable browser voice note recording when supported and permitted by app config (default `true`). */
  enableVoiceRecording?: boolean;
  /** Render message text using safe Markdown formatting (default `false`, plain text). */
  enableMarkdown?: boolean;
  /** Optional custom renderer for non-deleted message text (overrides plain-text / Markdown rendering). */
  renderMessageContent?: (message: ChatMessage) => ReactNode;
  onForwardMessage?: (message: ChatMessage) => void;
  /** Notified whenever the active room's message list scrolls away from / back to the bottom. */
  onAtBottomChange?: (atBottom: boolean) => void;
  /** Custom empty placeholder shown on desktop when no conversation is selected. */
  emptyState?: ReactNode;
  /** Color theme override. Omit or pass `"system"` to follow OS appearance automatically. */
  theme?: "light" | "dark" | "system";
  className?: string;
}

/**
 * Complete drop-in split-pane Chat application (`ChatInbox` + `ChatRoom`) with
 * controlled/uncontrolled selection and automatic mobile single-pane navigation.
 */
export function ChatApp({
  channelId,
  onSelectChannel,
  initialChannelId = null,
  hydrateAll = false,
  inboxTitle,
  inboxHeaderAction,
  roomHeaderActions,
  showMuteToggle = true,
  enableVoiceRecording = true,
  enableMarkdown = false,
  renderMessageContent,
  onForwardMessage,
  onAtBottomChange,
  emptyState,
  theme,
  className,
}: ChatAppProps) {
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(
    initialChannelId,
  );
  const isControlled = channelId !== undefined;
  const activeId = isControlled ? channelId : internalSelectedId;
  const resolvedTheme = theme === "system" ? undefined : theme;

  const handleSelect = (nextId: string | null, conv?: Conversation) => {
    if (!isControlled) {
      setInternalSelectedId(nextId);
    }
    onSelectChannel?.(nextId, conv);
  };

  return (
    <div
      className={className ? `ch-app ${className}` : "ch-app"}
      data-theme={resolvedTheme}
      data-has-active={activeId ? "true" : "false"}
    >
      <ChatInbox
        title={inboxTitle}
        headerAction={inboxHeaderAction}
        activeChannelId={activeId}
        onSelectChannel={(id, conv) => handleSelect(id, conv)}
        hydrateAll={hydrateAll}
      />
      {activeId ? (
        <ChatRoom
          channelId={activeId}
          headerActions={roomHeaderActions}
          showMuteToggle={showMuteToggle}
          enableVoiceRecording={enableVoiceRecording}
          enableMarkdown={enableMarkdown}
          renderMessageContent={renderMessageContent}
          onForwardMessage={onForwardMessage}
          onAtBottomChange={onAtBottomChange}
          onBack={() => handleSelect(null)}
          backButtonMobileOnly
        />
      ) : (
        <div className="ch-empty ch-app-empty">
          {emptyState ?? "Select a conversation to start messaging."}
        </div>
      )}
    </div>
  );
}
