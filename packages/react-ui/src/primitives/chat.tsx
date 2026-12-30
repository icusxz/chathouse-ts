import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { DropdownMenu, Popover, Slot } from "radix-ui";
import type { ChatMessage, SubscriptionMode } from "@chathouse/chat-core";
import { CHAT_TOPICS, getChatClientStore } from "@chathouse/chat-core/internal";
import { compareSnowflakeAsc, maxSnowflake } from "@chathouse/shared/internal";
import {
  downsampleWaveform,
  formatVoiceDuration,
  useAttachmentDownload,
  useAttachmentUrl,
  useChannel,
  useChatClient,
  useChatConfig,
  useChatStatus,
  useMessageActions,
  useMessages,
  useReadReceipts,
  useTyping,
  useVoiceRecorder,
} from "@chathouse/chat-react";
import {
  formatBytes,
  summarizeAttachments,
  validateStagedFiles,
  type AttachmentInput,
  type AttachmentLimits,
  type MessageAttachment,
} from "@chathouse/shared";
import {
  CloseIcon,
  DownloadIcon,
  MicIcon,
  MoreHorizontalIcon,
  PaperclipIcon,
  PauseIcon,
  PlayIcon,
  ReplyIcon,
  SendIcon,
  SmileIcon,
  TrashIcon,
} from "../icons";
import { ImageLightbox } from "./lightbox";

// ---------------------------------------------------------------------------
// Room Context
// ---------------------------------------------------------------------------

export interface ChatRoomContextValue {
  channelId: string;
  replyTo: ChatMessage | null;
  setReplyTo: (msg: ChatMessage | null) => void;
  editingMessage: ChatMessage | null;
  setEditingMessage: (msg: ChatMessage | null) => void;
  isAtBottom: boolean;
  setIsAtBottom: (atBottom: boolean) => void;
  unseenBelowCount: number;
  setUnseenBelowCount: (count: number | ((prev: number) => number)) => void;
  latestConfirmedMessageId: string | null;
  setLatestConfirmedMessageId: (id: string | null) => void;
  highlightedMessageId: string | null;
  /** Message ID currently selected via touch tap to reveal its action trigger. */
  activeMessageId: string | null;
  setActiveMessageId: (
    id: string | null | ((prev: string | null) => string | null),
  ) => void;
  jumpToMessage: (messageId: string) => void;
  scrollToBottom: (behavior?: ScrollBehavior) => void;
  registerMessageElement: (messageId: string, node: HTMLElement | null) => void;
  registerScrollToBottom: (
    fn: ((behavior?: ScrollBehavior) => void) | null,
  ) => void;
}

const ChatRoomContext = createContext<ChatRoomContextValue | null>(null);

export function useChatRoomContext(): ChatRoomContextValue {
  const ctx = useContext(ChatRoomContext);
  if (!ctx) {
    throw new Error("Chat.* primitives must be rendered inside <Chat.Room>.");
  }
  return ctx;
}

const ChatMessageContext = createContext<ChatMessage | null>(null);

interface ChatMessageActionsControl {
  actionsOpen: boolean;
  setActionsOpen: (open: boolean) => void;
  setReactionPickerOpen: (open: boolean) => void;
  registerActionsMenu: (mounted: boolean) => void;
}

const ChatMessageActionsControlContext =
  createContext<ChatMessageActionsControl | null>(null);

export function useChatMessageContext(): ChatMessage {
  const msg = useContext(ChatMessageContext);
  if (!msg) {
    throw new Error(
      "Chat.Message* child primitives must be rendered inside <Chat.Message>.",
    );
  }
  return msg;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatQuotedSnippet(msg: ChatMessage): string {
  if (msg.isDeleted) return "Deleted message";
  const trimmed = msg.content.trim();
  if (trimmed) return trimmed;
  if (msg.attachments.length > 0) return summarizeAttachments(msg.attachments);
  return "Message";
}

function formatQuotedAuthor(msg: ChatMessage): string {
  if (msg.isMine) return "You";
  return msg.sender?.displayName || msg.senderId;
}

function isFinePointerDevice(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return true;
  }
  return window.matchMedia("(pointer: fine)").matches;
}

interface ChannelReadSnapshot {
  latestConfirmedMessageId: string | null;
  latestIncomingMessageId: string | null;
  knownReadMessageId: string | null;
  hasUnread: boolean;
}

const EMPTY_CHANNEL_READ_SNAPSHOT: ChannelReadSnapshot = {
  latestConfirmedMessageId: null,
  latestIncomingMessageId: null,
  knownReadMessageId: null,
  hasUnread: false,
};

/**
 * Synchronously derives channel-scoped read targets from the core store so
 * switching channels can never expose a previous channel's message ID or race
 * with parent/child `useEffect` ordering.
 */
function useChannelReadSnapshot(channelId: string): ChannelReadSnapshot {
  const client = useChatClient();
  const store = getChatClientStore(client);
  const cacheRef = useRef<{
    channelId: string;
    messageIds: readonly string[] | undefined;
    currentUserId: string | null;
    myReadMessageId: string | null;
    convLastReadMessageId: string | null;
    hasUnread: boolean;
    snapshot: ChannelReadSnapshot;
  } | null>(null);

  return useSyncExternalStore(
    useCallback(
      (onStoreChange) =>
        store.subscribeTopics(
          [
            CHAT_TOPICS.messages(channelId),
            CHAT_TOPICS.watermarks(channelId),
            CHAT_TOPICS.channel(channelId),
            CHAT_TOPICS.currentUser,
          ],
          onStoreChange,
        ),
      [store, channelId],
    ),
    () => {
      const s = store.getState();
      const messageIds = s.timelines[channelId]?.messageIds;
      const currentUserId = s.currentUserId;
      const myReadMessageId =
        s.watermarksByChannel[channelId]?.myReadMessageId ?? null;
      const conv = s.conversationsById[channelId];
      const convLastReadMessageId = conv?.lastReadMessageId ?? null;
      const hasUnread = Boolean(
        conv?.hasUnread || (conv?.unreadCount ?? 0) > 0,
      );
      const cached = cacheRef.current;

      if (
        cached &&
        cached.channelId === channelId &&
        cached.messageIds === messageIds &&
        cached.currentUserId === currentUserId &&
        cached.myReadMessageId === myReadMessageId &&
        cached.convLastReadMessageId === convLastReadMessageId &&
        cached.hasUnread === hasUnread
      ) {
        return cached.snapshot;
      }

      const latestConfirmedMessageId =
        messageIds && messageIds.length > 0
          ? (messageIds[messageIds.length - 1] ?? null)
          : null;

      let latestIncomingMessageId: string | null = null;
      if (messageIds && messageIds.length > 0) {
        for (let i = messageIds.length - 1; i >= 0; i--) {
          const id = messageIds[i]!;
          const raw = s.messagesById[id];
          if (!raw) continue;
          if (currentUserId === null || raw.senderId !== currentUserId) {
            latestIncomingMessageId = id;
            break;
          }
        }
      }

      const snapshot: ChannelReadSnapshot = {
        latestConfirmedMessageId,
        latestIncomingMessageId,
        knownReadMessageId:
          maxSnowflake(myReadMessageId, convLastReadMessageId) ?? null,
        hasUnread,
      };
      cacheRef.current = {
        channelId,
        messageIds,
        currentUserId,
        myReadMessageId,
        convLastReadMessageId,
        hasUnread,
        snapshot,
      };
      return snapshot;
    },
    () => EMPTY_CHANNEL_READ_SNAPSHOT,
  );
}

// ---------------------------------------------------------------------------
// Chat.Room
// ---------------------------------------------------------------------------

export interface ChatRoomPrimitiveProps extends HTMLAttributes<HTMLDivElement> {
  channelId: string;
  mode?: SubscriptionMode;
  asChild?: boolean;
  /** Called whenever the message list crosses the bottom anchor threshold. */
  onAtBottomChange?: (atBottom: boolean) => void;
  children?: ReactNode;
}

export const ChatRoomPrimitive = forwardRef<
  HTMLDivElement,
  ChatRoomPrimitiveProps
>(function ChatRoomPrimitive(
  {
    channelId,
    mode = "active",
    asChild = false,
    onAtBottomChange,
    children,
    ...rest
  },
  ref,
) {
  const client = useChatClient();
  useChannel(channelId, { mode });
  const [replyTo, setReplyToState] = useState<ChatMessage | null>(null);
  const [editingMessage, setEditingMessageState] = useState<ChatMessage | null>(
    null,
  );
  const setReplyTo = useCallback((msg: ChatMessage | null) => {
    setReplyToState(msg);
    if (msg) setEditingMessageState(null);
  }, []);
  const setEditingMessage = useCallback((msg: ChatMessage | null) => {
    setEditingMessageState(msg);
    if (msg) setReplyToState(null);
  }, []);
  const [isAtBottom, setIsAtBottomState] = useState(true);
  const [unseenBelowCount, setUnseenBelowCount] = useState(0);
  const { latestConfirmedMessageId } = useChannelReadSnapshot(channelId);
  const setLatestConfirmedMessageId = useCallback((_id: string | null) => {
    // Derived synchronously from the core store per channelId; retained for API compatibility.
  }, []);
  const [highlightedMessageId, setHighlightedMessageId] = useState<
    string | null
  >(null);
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);

  const onAtBottomChangeRef = useRef(onAtBottomChange);
  onAtBottomChangeRef.current = onAtBottomChange;

  const messageNodesRef = useRef<Map<string, HTMLElement>>(new Map());
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollToBottomFnRef = useRef<
    ((behavior?: ScrollBehavior) => void) | null
  >(null);
  const roomElRef = useRef<HTMLDivElement | null>(null);

  const setRoomRefs = useCallback(
    (node: HTMLDivElement | null) => {
      roomElRef.current = node;
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );

  const setIsAtBottom = useCallback((atBottom: boolean) => {
    setIsAtBottomState((prev) => {
      if (prev !== atBottom) {
        onAtBottomChangeRef.current?.(atBottom);
      }
      return atBottom;
    });
  }, []);

  // Keep core client informed about scrolled-up viewport so unread badges remain accurate.
  useEffect(() => {
    client.setChannelViewportAtBottom(channelId, isAtBottom);
    return () => {
      client.setChannelViewportAtBottom(channelId, true);
    };
  }, [client, channelId, isAtBottom]);

  // Auto-clear reply/edit draft if the target message is deleted live.
  useEffect(() => {
    return client.on(
      "message:deleted",
      ({ channelId: deletedChId, messageId }) => {
        if (deletedChId !== channelId) return;
        setReplyToState((cur) => (cur?.id === messageId ? null : cur));
        setEditingMessageState((cur) => (cur?.id === messageId ? null : cur));
        setActiveMessageId((cur) => (cur === messageId ? null : cur));
      },
    );
  }, [client, channelId]);

  // Dismiss touch-revealed message actions on outside pointerdown or Escape.
  useEffect(() => {
    if (!activeMessageId || typeof document === "undefined") return;
    const escapedId = activeMessageId.replace(/"/g, '\\"');
    const onPointerDownOutside = (e: globalThis.PointerEvent) => {
      const target =
        e.target instanceof Element
          ? e.target
          : ((e.target as Node | null)?.parentElement ?? null);
      if (!target) return;
      if (
        target.closest(
          `[data-ch-message][data-message-id="${escapedId}"], [data-ch-actions-menu], [data-ch-reaction-popover]`,
        )
      ) {
        return;
      }
      setActiveMessageId(null);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        setActiveMessageId(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDownOutside, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDownOutside, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [activeMessageId]);

  // Clear draft reply/edit targets and highlight state when switching channels.
  useEffect(() => {
    setReplyToState(null);
    setEditingMessageState(null);
    setIsAtBottom(true);
    setUnseenBelowCount(0);
    setHighlightedMessageId(null);
    setActiveMessageId(null);
    messageNodesRef.current.clear();
    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, [channelId, setIsAtBottom]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const registerMessageElement = useCallback(
    (messageId: string, node: HTMLElement | null) => {
      if (node) {
        messageNodesRef.current.set(messageId, node);
      } else {
        messageNodesRef.current.delete(messageId);
      }
    },
    [],
  );

  const registerScrollToBottom = useCallback(
    (fn: ((behavior?: ScrollBehavior) => void) | null) => {
      scrollToBottomFnRef.current = fn;
    },
    [],
  );

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    scrollToBottomFnRef.current?.(behavior);
  }, []);

  const jumpToMessage = useCallback((messageId: string) => {
    const target =
      messageNodesRef.current.get(messageId) ??
      (roomElRef.current?.querySelector(
        `[data-ch-message][data-message-id="${messageId.replace(/"/g, '\\"')}"]`,
      ) as HTMLElement | null);

    if (!target) return;
    if (typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    setHighlightedMessageId(messageId);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedMessageId((cur) => (cur === messageId ? null : cur));
    }, 1600);
  }, []);

  const ctxValue = useMemo<ChatRoomContextValue>(
    () => ({
      channelId,
      replyTo,
      setReplyTo,
      editingMessage,
      setEditingMessage,
      isAtBottom,
      setIsAtBottom,
      unseenBelowCount,
      setUnseenBelowCount,
      latestConfirmedMessageId,
      setLatestConfirmedMessageId,
      highlightedMessageId,
      activeMessageId,
      setActiveMessageId,
      jumpToMessage,
      scrollToBottom,
      registerMessageElement,
      registerScrollToBottom,
    }),
    [
      channelId,
      replyTo,
      editingMessage,
      isAtBottom,
      setIsAtBottom,
      unseenBelowCount,
      latestConfirmedMessageId,
      highlightedMessageId,
      activeMessageId,
      jumpToMessage,
      scrollToBottom,
      registerMessageElement,
      registerScrollToBottom,
    ],
  );

  const Comp = asChild ? Slot.Root : "div";
  return (
    <ChatRoomContext.Provider value={ctxValue}>
      <Comp
        ref={setRoomRefs}
        data-ch-room=""
        data-channel-id={channelId}
        data-at-bottom={isAtBottom ? "true" : "false"}
        {...rest}
      >
        {children}
      </Comp>
    </ChatRoomContext.Provider>
  );
});

// ---------------------------------------------------------------------------
// Chat.MessageList (Bottom-Anchored Scroll Sticking + Older-Page Anchor Restoration)
// ---------------------------------------------------------------------------

export interface ChatMessageListRenderState {
  messages: ChatMessage[];
  /** Latest confirmed message ID (excludes unsent optimistic messages). */
  latestConfirmedMessageId: string | null;
  hasOlder: boolean;
  isLoading: boolean;
  isLoadingOlder: boolean;
  isAtBottom: boolean;
  /** Number of new incoming messages that arrived while scrolled up away from bottom. */
  unseenBelowCount: number;
  error: Error | null;
  loadOlder: () => Promise<void>;
  refresh: () => Promise<void>;
  scrollToBottom: (behavior?: ScrollBehavior) => void;
}

export interface ChatMessageListPrimitiveProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  "children"
> {
  pageSize?: number;
  /** Distance from bottom (px) still considered "at bottom" for auto-stick (default `64`). */
  stickThresholdPx?: number;
  /** Auto-trigger `loadOlder()` when scrolled within this distance from top (px, default `120`; `0` disables). */
  autoLoadOlderThresholdPx?: number;
  children: ReactNode | ((state: ChatMessageListRenderState) => ReactNode);
}

export const ChatMessageListPrimitive = forwardRef<
  HTMLDivElement,
  ChatMessageListPrimitiveProps
>(function ChatMessageListPrimitive(
  {
    pageSize = 50,
    stickThresholdPx = 64,
    autoLoadOlderThresholdPx = 120,
    children,
    onScroll,
    ...rest
  },
  forwardedRef,
) {
  const {
    channelId,
    isAtBottom,
    setIsAtBottom,
    unseenBelowCount,
    setUnseenBelowCount,
    setActiveMessageId,
    registerScrollToBottom,
  } = useChatRoomContext();
  const {
    messages,
    latestConfirmedMessageId,
    hasOlder,
    isLoading,
    isLoadingOlder,
    error,
    loadOlder,
    refresh,
  } = useMessages(channelId, {
    pageSize,
    subscribe: "manual",
  });

  const containerRef = useRef<HTMLDivElement | null>(null);
  const setRefs = useCallback(
    (node: HTMLDivElement | null) => {
      containerRef.current = node;
      if (typeof forwardedRef === "function") forwardedRef(node);
      else if (forwardedRef) forwardedRef.current = node;
    },
    [forwardedRef],
  );

  const prevScrollHeightRef = useRef(0);
  const prevFirstIdRef = useRef<string | null>(null);
  const prevLastIdRef = useRef<string | null>(null);
  const prevChannelRef = useRef<string>(channelId);

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = "auto") => {
      const el = containerRef.current;
      if (!el) return;
      if (typeof el.scrollTo === "function") {
        el.scrollTo({ top: el.scrollHeight, behavior });
      } else {
        el.scrollTop = el.scrollHeight;
      }
      setIsAtBottom(true);
      setUnseenBelowCount(0);
    },
    [setIsAtBottom, setUnseenBelowCount],
  );

  useEffect(() => {
    registerScrollToBottom(scrollToBottom);
    return () => registerScrollToBottom(null);
  }, [registerScrollToBottom, scrollToBottom]);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const firstId = messages[0]?.id ?? null;
    const lastMsg = messages[messages.length - 1] ?? null;
    const lastId = lastMsg?.id ?? null;
    const channelChanged = prevChannelRef.current !== channelId;

    if (channelChanged) {
      prevChannelRef.current = channelId;
      prevFirstIdRef.current = firstId;
      prevLastIdRef.current = lastId;
      prevScrollHeightRef.current = el.scrollHeight;
      el.scrollTop = el.scrollHeight;
      setIsAtBottom(true);
      setUnseenBelowCount(0);
      return;
    }

    // Prepended older messages -> preserve visual anchor by adding delta scrollHeight!
    if (
      prevFirstIdRef.current &&
      firstId &&
      firstId !== prevFirstIdRef.current &&
      lastId === prevLastIdRef.current
    ) {
      const delta = el.scrollHeight - prevScrollHeightRef.current;
      if (delta > 0) {
        el.scrollTop += delta;
      }
    } else if (lastId && lastId !== prevLastIdRef.current) {
      // Initial population or newly appended tail message(s).
      if (!prevLastIdRef.current || isAtBottom || lastMsg?.isMine) {
        // Always follow our own newly sent message even if we were scrolled up reading history.
        el.scrollTop = el.scrollHeight;
        if (!isAtBottom) setIsAtBottom(true);
        setUnseenBelowCount(0);
      } else {
        const prevIdx = messages.findIndex(
          (m) => m.id === prevLastIdRef.current,
        );
        const newlyAdded =
          prevIdx >= 0
            ? messages
                .slice(prevIdx + 1)
                .filter((m) => !m.isMine && !m.isDeleted).length
            : 1;
        if (newlyAdded > 0) {
          setUnseenBelowCount((prev) => prev + newlyAdded);
        }
      }
    }

    prevFirstIdRef.current = firstId;
    prevLastIdRef.current = lastId;
    prevScrollHeightRef.current = el.scrollHeight;
  }, [channelId, messages, isAtBottom, setIsAtBottom, setUnseenBelowCount]);

  const handleScroll = useCallback(
    (evt: React.UIEvent<HTMLDivElement>) => {
      const el = evt.currentTarget;
      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      const nextAtBottom = distFromBottom <= stickThresholdPx;
      if (nextAtBottom !== isAtBottom) {
        setIsAtBottom(nextAtBottom);
      }
      if (nextAtBottom) {
        setUnseenBelowCount(0);
      }
      setActiveMessageId((cur) => (cur ? null : cur));
      if (
        autoLoadOlderThresholdPx > 0 &&
        el.scrollTop <= autoLoadOlderThresholdPx &&
        hasOlder &&
        !isLoadingOlder
      ) {
        prevScrollHeightRef.current = el.scrollHeight;
        void loadOlder();
      }
      onScroll?.(evt);
    },
    [
      stickThresholdPx,
      isAtBottom,
      setIsAtBottom,
      setUnseenBelowCount,
      setActiveMessageId,
      autoLoadOlderThresholdPx,
      hasOlder,
      isLoadingOlder,
      loadOlder,
      onScroll,
    ],
  );

  const renderState: ChatMessageListRenderState = {
    messages,
    latestConfirmedMessageId,
    hasOlder,
    isLoading,
    isLoadingOlder,
    isAtBottom,
    unseenBelowCount,
    error,
    loadOlder,
    refresh,
    scrollToBottom,
  };

  return (
    <div
      ref={setRefs}
      role="log"
      aria-live="polite"
      aria-relevant="additions"
      data-ch-message-list=""
      data-loading={isLoading ? "true" : "false"}
      data-has-older={hasOlder ? "true" : "false"}
      data-at-bottom={isAtBottom ? "true" : "false"}
      onScroll={handleScroll}
      {...rest}
    >
      {typeof children === "function" ? children(renderState) : children}
    </div>
  );
});

// ---------------------------------------------------------------------------
// Chat.Message & Sub-Primitives
// ---------------------------------------------------------------------------

const SWIPE_LOCK_THRESHOLD_PX = 14;
const SWIPE_REPLY_THRESHOLD_PX = 44;
const SWIPE_REPLY_MAX_PX = 64;
const TOUCH_TAP_SLOP_PX = 10;
const LONG_PRESS_DURATION_MS = 420;
const INTERACTIVE_TARGET_SELECTOR =
  'button, a, textarea, input, select, audio, video, [role="button"], [role="slider"], [role="menuitem"], [data-ch-reply-preview], [data-ch-message-tools]';

export interface ChatMessagePrimitiveProps extends HTMLAttributes<HTMLElement> {
  message: ChatMessage;
  asChild?: boolean;
  /** Enable slide-right-to-reply gesture on non-deleted messages (default `true`). */
  enableSwipeToReply?: boolean;
  /** Enable touch tap-to-reveal and long-press message actions on touch/pen devices (default `true`). */
  enableTouchActions?: boolean;
}

export const ChatMessagePrimitive = forwardRef<
  HTMLElement,
  ChatMessagePrimitiveProps
>(function ChatMessagePrimitive(
  {
    message,
    asChild = false,
    enableSwipeToReply = true,
    enableTouchActions = true,
    children,
    style,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onContextMenu,
    onClickCapture,
    ...rest
  },
  ref,
) {
  const {
    highlightedMessageId,
    activeMessageId,
    setActiveMessageId,
    registerMessageElement,
    setReplyTo,
  } = useChatRoomContext();
  const [swipeX, setSwipeX] = useState(0);
  const [isSwiping, setIsSwiping] = useState(false);
  const [actionsOpen, setActionsOpenState] = useState(false);
  const [reactionPickerOpen, setReactionPickerOpen] = useState(false);
  const hasActionsMenuRef = useRef(false);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressContextMenuUntilRef = useRef(0);
  const suppressClickUntilRef = useRef(0);
  const swipeRef = useRef<{
    pointerId: number;
    pointerType: string;
    startX: number;
    startY: number;
    locked: "horizontal" | "vertical" | null;
    offset: number;
    vibrated: boolean;
    moved: boolean;
    longPressed: boolean;
  } | null>(null);

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearLongPressTimer, [clearLongPressTimer]);

  const setActionsOpen = useCallback(
    (open: boolean) => {
      setActionsOpenState(open);
      if (!open) {
        setActiveMessageId((cur) => (cur === message.id ? null : cur));
      }
    },
    [message.id, setActiveMessageId],
  );

  const registerActionsMenu = useCallback((mounted: boolean) => {
    hasActionsMenuRef.current = mounted;
  }, []);

  const actionsControl = useMemo<ChatMessageActionsControl>(
    () => ({
      actionsOpen,
      setActionsOpen,
      setReactionPickerOpen,
      registerActionsMenu,
    }),
    [actionsOpen, setActionsOpen, registerActionsMenu],
  );

  const setRefs = useCallback(
    (node: HTMLElement | null) => {
      registerMessageElement(message.id, node);
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [registerMessageElement, message.id, ref],
  );

  const canSwipe =
    enableSwipeToReply &&
    !message.isDeleted &&
    message.status !== "sending" &&
    message.status !== "uploading";
  const canTouchActions = enableTouchActions && !message.isDeleted;

  const handlePointerDown = (e: PointerEvent<HTMLElement>) => {
    onPointerDown?.(e);
    if (!canSwipe && !canTouchActions) return;
    const isTouchOrPen = e.pointerType === "touch" || e.pointerType === "pen";
    const isPrimaryMouse = e.pointerType === "mouse" && e.button === 0;
    if (!isTouchOrPen && !(canSwipe && isPrimaryMouse)) {
      return;
    }
    const target =
      e.target instanceof Element
        ? e.target
        : ((e.target as Node | null)?.parentElement ?? null);
    if (target?.closest(INTERACTIVE_TARGET_SELECTOR)) {
      return;
    }
    // Cancel any previous pointer sequence (e.g. second finger for pinch-zoom).
    if (swipeRef.current && swipeRef.current.pointerId !== e.pointerId) {
      clearLongPressTimer();
      swipeRef.current = null;
      setIsSwiping(false);
      setSwipeX(0);
      return;
    }
    clearLongPressTimer();
    const state = {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      startX: e.clientX,
      startY: e.clientY,
      locked: null as "horizontal" | "vertical" | null,
      offset: 0,
      vibrated: false,
      moved: false,
      longPressed: false,
    };
    swipeRef.current = state;

    if (isTouchOrPen && canTouchActions) {
      longPressTimerRef.current = setTimeout(() => {
        longPressTimerRef.current = null;
        if (swipeRef.current !== state || state.moved || state.locked) return;
        state.longPressed = true;
        const now = Date.now();
        suppressContextMenuUntilRef.current = now + 800;
        suppressClickUntilRef.current = now + 800;
        if (typeof window !== "undefined") {
          window.getSelection?.()?.removeAllRanges();
        }
        if (
          typeof navigator !== "undefined" &&
          typeof navigator.vibrate === "function"
        ) {
          try {
            navigator.vibrate(12);
          } catch {
            // ignore
          }
        }
        setActiveMessageId(message.id);
        if (hasActionsMenuRef.current) {
          setActionsOpenState(true);
        }
      }, LONG_PRESS_DURATION_MS);
    }
  };

  const handlePointerMove = (e: PointerEvent<HTMLElement>) => {
    onPointerMove?.(e);
    const s = swipeRef.current;
    if (!s || s.pointerId !== e.pointerId) return;
    if (s.longPressed) return;
    if (s.pointerType === "mouse" && (e.buttons & 1) === 0) {
      finishSwipe(e, true);
      return;
    }
    const dx = e.clientX - s.startX;
    const dy = e.clientY - s.startY;

    if (
      !s.moved &&
      (Math.abs(dx) > TOUCH_TAP_SLOP_PX || Math.abs(dy) > TOUCH_TAP_SLOP_PX)
    ) {
      s.moved = true;
      clearLongPressTimer();
    }

    if (!canSwipe) return;

    if (!s.locked) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) {
        s.locked = "vertical";
        clearLongPressTimer();
        return;
      }
      if (dx > SWIPE_LOCK_THRESHOLD_PX && dx > Math.abs(dy) * 1.4) {
        s.locked = "horizontal";
        s.moved = true;
        clearLongPressTimer();
        setIsSwiping(true);
        try {
          e.currentTarget.setPointerCapture?.(e.pointerId);
        } catch {
          // ignore if capture is unsupported (e.g. jsdom)
        }
        if (s.pointerType === "mouse" && typeof window !== "undefined") {
          window.getSelection?.()?.removeAllRanges();
        }
      } else {
        return;
      }
    }
    if (s.locked !== "horizontal") return;

    const clamped = Math.max(
      0,
      Math.min(SWIPE_REPLY_MAX_PX, dx - SWIPE_LOCK_THRESHOLD_PX),
    );
    s.offset = clamped;
    setSwipeX(clamped);

    if (clamped >= SWIPE_REPLY_THRESHOLD_PX && !s.vibrated) {
      s.vibrated = true;
      if (
        typeof navigator !== "undefined" &&
        typeof navigator.vibrate === "function"
      ) {
        try {
          navigator.vibrate(14);
        } catch {
          // ignore
        }
      }
    } else if (clamped < SWIPE_REPLY_THRESHOLD_PX - 8) {
      s.vibrated = false;
    }
  };

  const finishSwipe = (e: PointerEvent<HTMLElement>, cancelled: boolean) => {
    const s = swipeRef.current;
    if (!s || s.pointerId !== e.pointerId) return;
    swipeRef.current = null;
    clearLongPressTimer();
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    const shouldReply =
      !cancelled &&
      s.locked === "horizontal" &&
      s.offset >= SWIPE_REPLY_THRESHOLD_PX;
    const isTouchTap =
      !cancelled &&
      canTouchActions &&
      (s.pointerType === "touch" || s.pointerType === "pen") &&
      !s.moved &&
      !s.longPressed &&
      s.locked === null;

    setIsSwiping(false);
    setSwipeX(0);
    if (shouldReply) {
      setReplyTo(message);
    } else if (isTouchTap) {
      const selectedText =
        typeof window !== "undefined"
          ? (window.getSelection?.()?.toString().trim() ?? "")
          : "";
      if (!selectedText) {
        setActiveMessageId((cur) => (cur === message.id ? null : message.id));
      }
    }
  };

  const handlePointerUp = (e: PointerEvent<HTMLElement>) => {
    onPointerUp?.(e);
    finishSwipe(e, false);
  };

  const handlePointerCancel = (e: PointerEvent<HTMLElement>) => {
    onPointerCancel?.(e);
    finishSwipe(e, true);
  };

  const handleContextMenu = (e: ReactMouseEvent<HTMLElement>) => {
    onContextMenu?.(e);
    if (Date.now() < suppressContextMenuUntilRef.current) {
      e.preventDefault();
    }
  };

  const handleClickCapture = (e: ReactMouseEvent<HTMLElement>) => {
    onClickCapture?.(e);
    if (Date.now() < suppressClickUntilRef.current) {
      suppressClickUntilRef.current = 0;
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const Comp = asChild ? Slot.Root : "article";
  const isHighlighted = highlightedMessageId === message.id;
  const isTouchActive = activeMessageId === message.id;
  const hasOpenMenu = actionsOpen || reactionPickerOpen;
  const swipeProgress = Math.min(1, swipeX / SWIPE_REPLY_THRESHOLD_PX);
  const swipeReady = swipeX >= SWIPE_REPLY_THRESHOLD_PX;
  const mergedStyle =
    swipeX > 0
      ? {
          ...style,
          transform: `translateX(${swipeX}px)`,
        }
      : style;

  return (
    <ChatMessageContext.Provider value={message}>
      <ChatMessageActionsControlContext.Provider value={actionsControl}>
        <Comp
          ref={setRefs as React.Ref<HTMLDivElement>}
          data-ch-message=""
          data-message-id={message.id}
          data-mine={message.isMine ? "true" : "false"}
          data-status={message.status}
          data-deleted={message.isDeleted ? "true" : "false"}
          data-edited={message.editedAt ? "true" : "false"}
          data-forwarded={message.forwardedFrom ? "true" : "false"}
          data-highlighted={isHighlighted ? "true" : "false"}
          data-active={isTouchActive ? "true" : "false"}
          data-actions-open={hasOpenMenu ? "true" : "false"}
          data-has-reactions={message.reactions.length > 0 ? "true" : "false"}
          data-swiping={isSwiping ? "true" : "false"}
          style={mergedStyle}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onContextMenu={handleContextMenu}
          onClickCapture={handleClickCapture}
          {...rest}
        >
          {!asChild && swipeX > 0 ? (
            <span
              data-ch-swipe-indicator=""
              data-ready={swipeReady ? "true" : "false"}
              aria-hidden="true"
              style={{
                opacity: Math.max(0.25, swipeProgress),
                transform: `translate3d(${-swipeX}px, -50%, 0) scale(${0.75 + swipeProgress * 0.25})`,
              }}
            >
              <ReplyIcon size={14} />
            </span>
          ) : null}
          {children}
        </Comp>
      </ChatMessageActionsControlContext.Provider>
    </ChatMessageContext.Provider>
  );
});

export interface ChatMessageReplyPreviewProps extends HTMLAttributes<HTMLElement> {
  render?: (parent: ChatMessage | null) => ReactNode;
  unavailableLabel?: string;
}

export function ChatMessageReplyPreview({
  render,
  unavailableLabel = "Original message unavailable",
  onClick,
  ...rest
}: ChatMessageReplyPreviewProps) {
  const { jumpToMessage } = useChatRoomContext();
  const message = useChatMessageContext();

  if (!message.replyToId && !message.replyTo) return null;

  const parent = message.replyTo;
  if (!parent) {
    return (
      <div
        data-ch-reply-preview=""
        data-unavailable="true"
        {...(rest as HTMLAttributes<HTMLDivElement>)}
      >
        {render ? (
          render(null)
        ) : (
          <span data-ch-reply-snippet="">{unavailableLabel}</span>
        )}
      </div>
    );
  }

  return (
    <button
      type="button"
      data-ch-reply-preview=""
      data-clickable="true"
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) {
          jumpToMessage(parent.id);
        }
      }}
      {...(rest as HTMLAttributes<HTMLButtonElement>)}
    >
      {render ? (
        render(parent)
      ) : (
        <>
          <strong data-ch-reply-author="">{formatQuotedAuthor(parent)}</strong>
          <span data-ch-reply-snippet="">{formatQuotedSnippet(parent)}</span>
        </>
      )}
    </button>
  );
}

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

let activeVoiceAudio: HTMLAudioElement | null = null;

function VoiceNotePlayer({
  url,
  attachment,
}: {
  url: string;
  attachment: MessageAttachment;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTimeMs, setCurrentTimeMs] = useState(0);
  const [audioDurationMs, setAudioDurationMs] = useState<number>(
    attachment.voiceMetadata?.durationMs ?? 0,
  );

  const bars = useMemo(() => {
    const raw = attachment.voiceMetadata?.waveform;
    if (!raw || raw.length === 0) {
      return Array.from({ length: 28 }, (_, i) => 24 + ((i * 19) % 52));
    }
    return raw.length > 36 ? downsampleWaveform(raw, 36) : raw;
  }, [attachment.voiceMetadata?.waveform]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;

    const onLoaded = () => {
      if (Number.isFinite(el.duration) && el.duration > 0) {
        setAudioDurationMs(Math.round(el.duration * 1000));
      }
    };
    const onTimeUpdate = () => {
      setCurrentTimeMs(Math.round(el.currentTime * 1000));
    };
    const onPlay = () => {
      if (activeVoiceAudio && activeVoiceAudio !== el) {
        activeVoiceAudio.pause();
      }
      activeVoiceAudio = el;
      setIsPlaying(true);
    };
    const onPause = () => {
      if (activeVoiceAudio === el) activeVoiceAudio = null;
      setIsPlaying(false);
    };
    const onEnded = () => {
      if (activeVoiceAudio === el) activeVoiceAudio = null;
      setIsPlaying(false);
      setCurrentTimeMs(0);
    };

    el.addEventListener("loadedmetadata", onLoaded);
    el.addEventListener("timeupdate", onTimeUpdate);
    el.addEventListener("play", onPlay);
    el.addEventListener("pause", onPause);
    el.addEventListener("ended", onEnded);

    return () => {
      el.pause();
      if (activeVoiceAudio === el) activeVoiceAudio = null;
      el.removeEventListener("loadedmetadata", onLoaded);
      el.removeEventListener("timeupdate", onTimeUpdate);
      el.removeEventListener("play", onPlay);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("ended", onEnded);
    };
  }, [url]);

  const togglePlay = useCallback(() => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play().catch(() => {});
    } else {
      el.pause();
    }
  }, []);

  const totalDurationMs =
    audioDurationMs > 0
      ? audioDurationMs
      : (attachment.voiceMetadata?.durationMs ?? 0);
  const progress =
    totalDurationMs > 0
      ? Math.min(1, Math.max(0, currentTimeMs / totalDurationMs))
      : 0;

  const seekToFraction = useCallback(
    (fraction: number) => {
      const el = audioRef.current;
      if (!el) return;
      const clamped = Math.min(1, Math.max(0, fraction));
      const durSec =
        Number.isFinite(el.duration) && el.duration > 0
          ? el.duration
          : totalDurationMs / 1000;
      if (durSec > 0) {
        el.currentTime = clamped * durSec;
        setCurrentTimeMs(Math.round(el.currentTime * 1000));
      }
    },
    [totalDurationMs],
  );

  return (
    <div
      data-ch-attachment-voice=""
      data-playing={isPlaying ? "true" : "false"}
    >
      <audio ref={audioRef} src={url} preload="metadata" />
      <button
        type="button"
        data-ch-voice-play=""
        aria-label={isPlaying ? "Pause voice note" : "Play voice note"}
        onClick={togglePlay}
      >
        {isPlaying ? <PauseIcon size={12} /> : <PlayIcon size={12} />}
      </button>
      <div
        role="slider"
        tabIndex={0}
        aria-label="Voice note progress"
        aria-valuemin={0}
        aria-valuemax={Math.round(totalDurationMs / 1000)}
        aria-valuenow={Math.round(currentTimeMs / 1000)}
        data-ch-voice-waveform=""
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width > 0) {
            seekToFraction((e.clientX - rect.left) / rect.width);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight") {
            e.preventDefault();
            seekToFraction(progress + 0.1);
          } else if (e.key === "ArrowLeft") {
            e.preventDefault();
            seekToFraction(progress - 0.1);
          }
        }}
      >
        {bars.map((amp, idx) => {
          const ratio = (idx + 0.5) / bars.length;
          const played = progress > 0 && ratio <= progress;
          const heightPct = Math.max(18, Math.min(100, amp));
          return (
            <span
              key={idx}
              data-ch-voice-bar=""
              data-played={played ? "true" : "false"}
              style={{ height: `${heightPct}%` }}
            />
          );
        })}
      </div>
      <span data-ch-voice-time="">
        {formatVoiceDuration(
          isPlaying || currentTimeMs > 0 ? currentTimeMs : totalDurationMs,
        )}
      </span>
    </div>
  );
}

export interface ChatAttachmentItemProps {
  attachment: MessageAttachment;
  render?: (args: {
    attachment: MessageAttachment;
    url: string | null;
    isLoading: boolean;
    download: () => Promise<void>;
  }) => ReactNode;
}

function ChatAttachmentItem({ attachment, render }: ChatAttachmentItemProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inView = useNearViewport(containerRef);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const shouldAutoFetch =
    inView && (attachment.kind === "image" || attachment.kind === "voice");

  const { url, isLoading } = useAttachmentUrl(attachment.objectKey, {
    enabled: shouldAutoFetch,
  });
  const { download, isDownloading } = useAttachmentDownload();
  const triggerDownload = useCallback(
    () => download(attachment.objectKey, attachment.filename),
    [download, attachment.objectKey, attachment.filename],
  );

  if (render) {
    return (
      <div ref={containerRef}>
        {render({ attachment, url, isLoading, download: triggerDownload })}
      </div>
    );
  }

  if (attachment.kind === "image") {
    const dims = attachment.imageMetadata;
    const aspectStyle =
      dims && dims.width > 0 && dims.height > 0
        ? { aspectRatio: `${dims.width} / ${dims.height}` }
        : undefined;
    const isLocalPreview = attachment.objectKey.startsWith("local:");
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
              onDownload={
                isLocalPreview ? undefined : () => void triggerDownload()
              }
            />
          </>
        ) : (
          <span data-ch-attachment-loading="">
            {isLoading ? "Loading image..." : attachment.filename}
          </span>
        )}
      </div>
    );
  }

  if (attachment.kind === "voice") {
    return (
      <div ref={containerRef}>
        {url ? (
          <VoiceNotePlayer url={url} attachment={attachment} />
        ) : (
          <span data-ch-attachment-loading="">
            {isLoading ? "Loading voice note..." : attachment.filename}
          </span>
        )}
      </div>
    );
  }

  // Documents (`kind === "file"`) NEVER download eagerly on mount; fetch on explicit click.
  return (
    <div ref={containerRef}>
      <button
        type="button"
        data-ch-attachment-file=""
        disabled={isDownloading}
        onClick={() => void triggerDownload()}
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

export interface ChatMessageAttachmentsProps extends HTMLAttributes<HTMLDivElement> {
  renderItem?: ChatAttachmentItemProps["render"];
}

export function ChatMessageAttachments({
  renderItem,
  ...rest
}: ChatMessageAttachmentsProps) {
  const message = useChatMessageContext();
  if (message.isDeleted || message.attachments.length === 0) return null;
  const isImageGrid =
    message.attachments.length > 1 &&
    message.attachments.every((a) => a.kind === "image");
  return (
    <div
      data-ch-attachments=""
      data-count={message.attachments.length}
      data-media-grid={isImageGrid ? "true" : "false"}
      {...rest}
    >
      {message.attachments.map((att, idx) => (
        <ChatAttachmentItem
          key={
            message.clientMsgId
              ? `${message.clientMsgId}:${idx}`
              : att.objectKey
          }
          attachment={att}
          render={renderItem}
        />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Chat.ReactionPicker
// ---------------------------------------------------------------------------

const DEFAULT_QUICK_EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

export interface ChatReactionPickerProps {
  emojis?: readonly string[];
  trigger?: ReactNode;
  contentClassName?: string;
}

export function ChatReactionPicker({
  emojis = DEFAULT_QUICK_EMOJIS,
  trigger,
  contentClassName,
}: ChatReactionPickerProps) {
  const client = useChatClient();
  const message = useChatMessageContext();
  const actionsControl = useContext(ChatMessageActionsControlContext);
  const [open, setOpenState] = useState(false);

  const setOpen = useCallback(
    (next: boolean) => {
      setOpenState(next);
      actionsControl?.setReactionPickerOpen(next);
    },
    [actionsControl],
  );

  useEffect(() => {
    return () => {
      actionsControl?.setReactionPickerOpen(false);
    };
  }, [actionsControl]);

  if (
    message.isDeleted ||
    message.status === "sending" ||
    message.status === "uploading"
  ) {
    return null;
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild={Boolean(trigger)}>
        {trigger ?? (
          <button
            type="button"
            aria-label="Add reaction"
            data-ch-reaction-trigger=""
          >
            <SmileIcon size={15} />
          </button>
        )}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          sideOffset={6}
          collisionPadding={8}
          data-ch-reaction-popover=""
          className={contentClassName}
        >
          {emojis.map((emoji) => (
            <button
              key={emoji}
              type="button"
              data-ch-reaction-option=""
              onClick={() => {
                setOpen(false);
                void client.toggleReaction(
                  message.channelId,
                  message.id,
                  emoji,
                );
              }}
            >
              {emoji}
            </button>
          ))}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

// ---------------------------------------------------------------------------
// Chat.MessageActions
// ---------------------------------------------------------------------------

export interface ChatMessageActionsProps {
  trigger?: ReactNode;
  contentClassName?: string;
  itemClassName?: string;
  /** Quick reaction emojis rendered at the top of the actions menu (helpful on touch devices). */
  quickEmojis?: readonly string[];
  /** Controlled open state for the actions dropdown menu. */
  open?: boolean;
  /** Called when the actions dropdown menu opens or closes. */
  onOpenChange?: (open: boolean) => void;
  onForward?: (message: ChatMessage) => void;
}

export function ChatMessageActions({
  trigger,
  contentClassName,
  itemClassName,
  quickEmojis = DEFAULT_QUICK_EMOJIS,
  open,
  onOpenChange,
  onForward,
}: ChatMessageActionsProps) {
  const client = useChatClient();
  const { setReplyTo, setEditingMessage } = useChatRoomContext();
  const message = useChatMessageContext();
  const actionsControl = useContext(ChatMessageActionsControlContext);
  const { remove } = useMessageActions(message.channelId);

  useEffect(() => {
    if (message.isDeleted || !actionsControl) return;
    actionsControl.registerActionsMenu(true);
    return () => {
      actionsControl.registerActionsMenu(false);
    };
  }, [actionsControl, message.isDeleted]);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      onOpenChange?.(next);
      actionsControl?.setActionsOpen(next);
    },
    [onOpenChange, actionsControl],
  );

  if (message.isDeleted) return null;

  const resolvedOpen = open !== undefined ? open : actionsControl?.actionsOpen;

  const canReact =
    message.status !== "sending" &&
    message.status !== "uploading" &&
    quickEmojis.length > 0;

  return (
    <DropdownMenu.Root open={resolvedOpen} onOpenChange={handleOpenChange}>
      <DropdownMenu.Trigger asChild={Boolean(trigger)}>
        {trigger ?? (
          <button
            type="button"
            aria-label="Message actions"
            data-ch-actions-trigger=""
          >
            <MoreHorizontalIcon size={15} />
          </button>
        )}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          sideOffset={6}
          collisionPadding={8}
          data-ch-actions-menu=""
          className={contentClassName}
        >
          {canReact ? (
            <>
              <div data-ch-actions-reactions="">
                {quickEmojis.map((emoji) => (
                  <DropdownMenu.Item
                    key={emoji}
                    data-ch-reaction-option=""
                    onSelect={() =>
                      void client.toggleReaction(
                        message.channelId,
                        message.id,
                        emoji,
                      )
                    }
                  >
                    {emoji}
                  </DropdownMenu.Item>
                ))}
              </div>
              <DropdownMenu.Separator data-ch-actions-separator="" />
            </>
          ) : null}
          <DropdownMenu.Item
            data-ch-actions-item=""
            className={itemClassName}
            onSelect={() => setReplyTo(message)}
          >
            Reply
          </DropdownMenu.Item>
          {message.content &&
          typeof navigator !== "undefined" &&
          navigator.clipboard ? (
            <DropdownMenu.Item
              data-ch-actions-item=""
              className={itemClassName}
              onSelect={() =>
                void navigator.clipboard.writeText(message.content)
              }
            >
              Copy text
            </DropdownMenu.Item>
          ) : null}
          {onForward ? (
            <DropdownMenu.Item
              data-ch-actions-item=""
              className={itemClassName}
              onSelect={() => onForward(message)}
            >
              Forward
            </DropdownMenu.Item>
          ) : null}
          {message.canEdit ? (
            <DropdownMenu.Item
              data-ch-actions-item=""
              className={itemClassName}
              onSelect={() => setEditingMessage(message)}
            >
              Edit
            </DropdownMenu.Item>
          ) : null}
          {message.canDelete ? (
            <DropdownMenu.Item
              data-ch-actions-item=""
              data-destructive="true"
              className={itemClassName}
              onSelect={() => void remove(message.id)}
            >
              Delete
            </DropdownMenu.Item>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

// ---------------------------------------------------------------------------
// Chat.TypingIndicator
// ---------------------------------------------------------------------------

export interface ChatTypingIndicatorProps extends HTMLAttributes<HTMLDivElement> {
  render?: (typingText: string | null) => ReactNode;
}

export function ChatTypingIndicator({
  render,
  ...rest
}: ChatTypingIndicatorProps) {
  const { channelId } = useChatRoomContext();
  const { typingText } = useTyping(channelId);
  if (!typingText && !render) return null;
  return (
    <div role="status" aria-live="polite" data-ch-typing="" {...rest}>
      {render ? (
        render(typingText)
      ) : (
        <>
          <span data-ch-typing-dots="" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <span>{typingText}</span>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Chat.ReadObserver (Auto Mark Read on Viewport Entry + Visibility/Focus)
// ---------------------------------------------------------------------------

export interface ChatReadObserverProps {
  /**
   * Optional explicit confirmed message ID to mark read.
   * When omitted, automatically tracks the latest confirmed message ID
   * from `<Chat.MessageList>`.
   */
  latestMessageId?: string | null;
}

export function ChatReadObserver({ latestMessageId }: ChatReadObserverProps) {
  const { channelId, isAtBottom } = useChatRoomContext();
  const { status } = useChatStatus();
  const { markRead } = useReadReceipts(channelId);
  const {
    latestConfirmedMessageId,
    latestIncomingMessageId,
    knownReadMessageId,
    hasUnread,
  } = useChannelReadSnapshot(channelId);

  const effectiveLatestId = useMemo(() => {
    if (latestMessageId !== undefined) return latestMessageId;
    if (!latestConfirmedMessageId) return null;
    const hasUnreadIncoming =
      latestIncomingMessageId !== null &&
      (knownReadMessageId === null ||
        compareSnowflakeAsc(latestIncomingMessageId, knownReadMessageId) > 0);
    if (hasUnreadIncoming || hasUnread) {
      return latestConfirmedMessageId;
    }
    return null;
  }, [
    latestMessageId,
    latestConfirmedMessageId,
    latestIncomingMessageId,
    knownReadMessageId,
    hasUnread,
  ]);

  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const isVisibleRef = useRef(false);

  const flushRead = useCallback(() => {
    if (!effectiveLatestId || status !== "connected") return;
    const node = sentinelRef.current;
    const atViewportBottom =
      typeof IntersectionObserver === "undefined"
        ? isAtBottom
        : isVisibleRef.current ||
          (isAtBottom && node !== null && node.getClientRects().length > 0);
    if (!atViewportBottom) return;
    if (typeof document !== "undefined") {
      if (document.visibilityState !== "visible") return;
      if (typeof document.hasFocus === "function" && !document.hasFocus())
        return;
    }
    void markRead(effectiveLatestId).catch(() => {});
  }, [effectiveLatestId, status, isAtBottom, markRead]);

  const flushReadRef = useRef(flushRead);
  flushReadRef.current = flushRead;

  useEffect(() => {
    const node = sentinelRef.current;
    const onReturn = () => flushReadRef.current();

    let observer: IntersectionObserver | null = null;
    if (!node || typeof IntersectionObserver === "undefined") {
      isVisibleRef.current = true;
    } else {
      isVisibleRef.current = false;
      observer = new IntersectionObserver(
        (entries) => {
          isVisibleRef.current = entries.some((e) => e.isIntersecting);
          if (isVisibleRef.current) flushReadRef.current();
        },
        { threshold: 0 },
      );
      observer.observe(node);
    }

    if (typeof document !== "undefined" && typeof window !== "undefined") {
      document.addEventListener("visibilitychange", onReturn);
      window.addEventListener("focus", onReturn);
    }

    return () => {
      observer?.disconnect();
      if (typeof document !== "undefined" && typeof window !== "undefined") {
        document.removeEventListener("visibilitychange", onReturn);
        window.removeEventListener("focus", onReturn);
      }
    };
  }, [channelId]);

  useEffect(() => {
    flushRead();
  }, [flushRead]);

  return <div ref={sentinelRef} data-ch-read-sentinel="" aria-hidden="true" />;
}

// ---------------------------------------------------------------------------
// Chat.Composer (Paste, Drag-and-Drop, Enter-to-Send, Typing Throttle, Reply/Edit, Voice)
// ---------------------------------------------------------------------------

interface StagedFile {
  id: string;
  file: File;
  previewUrl?: string;
}

export interface ChatComposerPrimitiveProps extends Omit<
  HTMLAttributes<HTMLFormElement>,
  "onSubmit"
> {
  placeholder?: string;
  disabled?: boolean;
  sendLabel?: string;
  accept?: string;
  /** Enable browser voice note recording when supported and allowed by app config (default `true`). */
  enableVoiceRecording?: boolean;
  /** Maximum voice recording length in ms (default `300_000`). */
  maxVoiceDurationMs?: number;
  onSent?: (message: ChatMessage) => void;
  onError?: (err: unknown) => void;
}

export function ChatComposerPrimitive({
  placeholder,
  disabled = false,
  sendLabel = "Send",
  accept,
  enableVoiceRecording = true,
  maxVoiceDurationMs,
  onSent,
  onError,
  ...rest
}: ChatComposerPrimitiveProps) {
  const { channelId, replyTo, setReplyTo, editingMessage, setEditingMessage } =
    useChatRoomContext();
  const config = useChatConfig();
  const { send, edit } = useMessageActions(channelId);
  const { notifyTyping } = useTyping(channelId);

  const [text, setText] = useState("");
  const [stagedFiles, setStagedFiles] = useState<StagedFile[]>([]);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const stagedFilesRef = useRef<StagedFile[]>([]);
  stagedFilesRef.current = stagedFiles;

  const attachmentLimits = useMemo<AttachmentLimits | null>(
    () =>
      config
        ? {
            maxFileSizeBytes: config.fileSizeLimitBytes,
            maxAttachmentsPerItem: config.attachmentsLimitPerMessage,
            allowedMimeTypes: config.attachmentTypeAllowlist,
          }
        : null,
    [config],
  );

  const maxAttachments = config?.attachmentsLimitPerMessage ?? 10;
  const attachmentsDisabled = maxAttachments <= 0;
  const effectiveAccept =
    accept ??
    (config?.attachmentTypeAllowlist &&
    config.attachmentTypeAllowlist.length > 0
      ? config.attachmentTypeAllowlist.join(",")
      : undefined);

  const recorder = useVoiceRecorder({
    enabled:
      enableVoiceRecording &&
      !disabled &&
      !editingMessage &&
      !attachmentsDisabled,
    maxDurationMs: maxVoiceDurationMs,
    onError: (err) => onError?.(err),
  });

  const revokeStaged = useCallback((items: readonly StagedFile[]) => {
    if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function")
      return;
    for (const item of items) {
      if (item.previewUrl) {
        try {
          URL.revokeObjectURL(item.previewUrl);
        } catch {
          // ignore
        }
      }
    }
  }, []);

  const clearAllStaged = useCallback(() => {
    setStagedFiles((prev) => {
      revokeStaged(prev);
      return [];
    });
    setValidationError(null);
  }, [revokeStaged]);

  useEffect(() => {
    return () => {
      revokeStaged(stagedFilesRef.current);
    };
  }, [revokeStaged]);

  useEffect(() => {
    if (editingMessage) {
      setText(editingMessage.content);
      clearAllStaged();
      recorder.cancel();
      if (isFinePointerDevice()) {
        textareaRef.current?.focus();
      }
    }
  }, [editingMessage, clearAllStaged, recorder.cancel]);

  useEffect(() => {
    if (replyTo && isFinePointerDevice()) {
      textareaRef.current?.focus();
    }
  }, [replyTo]);

  useEffect(() => {
    recorder.cancel();
    clearAllStaged();
    setValidationError(null);
  }, [channelId, recorder.cancel, clearAllStaged]);

  // Smooth auto-growing textarea up to 120px without triggering a premature scrollbar.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.overflowY = "hidden";
    if (!text) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    const computed =
      typeof window !== "undefined" ? window.getComputedStyle(el) : null;
    const borderY = computed
      ? (parseFloat(computed.borderTopWidth) || 0) +
        (parseFloat(computed.borderBottomWidth) || 0)
      : 0;
    const maxPx = 120;
    const needed = el.scrollHeight + borderY;
    if (needed > maxPx) {
      el.style.height = `${maxPx}px`;
      el.style.overflowY = "auto";
    } else if (needed > 0) {
      el.style.height = `${Math.ceil(needed)}px`;
    }
  }, [text]);

  useEffect(() => {
    if (!recorder.isRecording) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        recorder.cancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [recorder.isRecording, recorder.cancel]);

  const sendVoiceNote = useCallback(async () => {
    if (disabled || isSubmitting) return;
    setIsSubmitting(true);
    try {
      const voiceAttachment = await recorder.stop();
      if (!voiceAttachment) return;
      const trimmed = text.trim();
      const msg = await send({
        text: trimmed,
        files: [voiceAttachment],
        replyToMessageId: replyTo?.id,
      });
      setText("");
      clearAllStaged();
      setReplyTo(null);
      onSent?.(msg);
    } catch (err) {
      setValidationError(
        err instanceof Error ? err.message : "Failed to send voice note.",
      );
      onError?.(err);
    } finally {
      setIsSubmitting(false);
    }
  }, [
    disabled,
    isSubmitting,
    recorder,
    text,
    send,
    replyTo,
    clearAllStaged,
    setReplyTo,
    onSent,
    onError,
  ]);

  const appendFiles = useCallback(
    (incoming: FileList | File[]) => {
      const arr = Array.from(incoming);
      if (arr.length === 0) return;

      const { acceptedIndexes, errors } = validateStagedFiles(
        stagedFilesRef.current.length,
        arr,
        attachmentLimits,
      );

      if (errors.length > 0) {
        setValidationError(errors.join(" "));
      } else {
        setValidationError(null);
      }

      if (acceptedIndexes.length === 0) return;

      const canCreateObjectUrl =
        typeof URL !== "undefined" && typeof URL.createObjectURL === "function";

      const nextItems: StagedFile[] = acceptedIndexes.map((idx) => {
        const file = arr[idx]!;
        return {
          id: `${file.name}-${file.size}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          file,
          previewUrl:
            canCreateObjectUrl && file.type.startsWith("image/")
              ? URL.createObjectURL(file)
              : undefined,
        };
      });

      setStagedFiles((prev) => [...prev, ...nextItems]);
    },
    [attachmentLimits],
  );

  const removeStagedFile = useCallback(
    (id: string) => {
      setStagedFiles((prev) => {
        const target = prev.find((item) => item.id === id);
        if (target) revokeStaged([target]);
        return prev.filter((item) => item.id !== id);
      });
      setValidationError(null);
    },
    [revokeStaged],
  );

  const submit = useCallback(async () => {
    if (disabled || isSubmitting) return;
    const trimmed = text.trim();
    if (!trimmed && stagedFiles.length === 0) return;

    setIsSubmitting(true);
    setValidationError(null);
    try {
      if (editingMessage) {
        await edit(editingMessage.id, trimmed);
        setEditingMessage(null);
        setText("");
      } else {
        const attachmentInputs: AttachmentInput[] = stagedFiles.map(
          ({ file }) => ({ file }),
        );
        const msg = await send({
          text: trimmed,
          files: attachmentInputs.length > 0 ? attachmentInputs : undefined,
          replyToMessageId: replyTo?.id,
        });
        setText("");
        clearAllStaged();
        setReplyTo(null);
        onSent?.(msg);
      }
    } catch (err) {
      setValidationError(
        err instanceof Error ? err.message : "Failed to send message.",
      );
      onError?.(err);
    } finally {
      setIsSubmitting(false);
    }
  }, [
    disabled,
    isSubmitting,
    text,
    stagedFiles,
    editingMessage,
    edit,
    setEditingMessage,
    send,
    clearAllStaged,
    replyTo,
    setReplyTo,
    onSent,
    onError,
  ]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submit();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    } else if (e.key === "Escape") {
      if (editingMessage) {
        setEditingMessage(null);
        setText("");
      } else if (replyTo) {
        setReplyTo(null);
      }
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (
      !editingMessage &&
      e.clipboardData?.files &&
      e.clipboardData.files.length > 0
    ) {
      appendFiles(e.clipboardData.files);
    }
  };

  const handleDragOver = (e: DragEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!editingMessage && !attachmentsDisabled && !isDragging)
      setIsDragging(true);
  };

  const handleDragLeave = () => setIsDragging(false);

  const handleDrop = (e: DragEvent<HTMLFormElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (
      !editingMessage &&
      e.dataTransfer?.files &&
      e.dataTransfer.files.length > 0
    ) {
      appendFiles(e.dataTransfer.files);
    }
  };

  const canSend = text.trim().length > 0 || stagedFiles.length > 0;
  const showVoiceTrigger = !editingMessage && !canSend && recorder.canRecord;
  const activeError = recorder.error || validationError;

  const computedPlaceholder =
    placeholder ??
    (editingMessage
      ? "Edit message..."
      : replyTo
        ? `Reply to ${formatQuotedAuthor(replyTo)}...`
        : stagedFiles.length > 0
          ? "Add a caption... (optional)"
          : "Type a message...");

  return (
    <form
      data-ch-composer=""
      data-dragging={isDragging ? "true" : "false"}
      data-submitting={isSubmitting ? "true" : "false"}
      onSubmit={handleSubmit}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      {...rest}
    >
      {replyTo ? (
        <div data-ch-composer-banner="" data-banner-kind="reply">
          <div data-ch-composer-banner-body="">
            <ReplyIcon size={13} />
            <span>
              Replying to <strong>{formatQuotedAuthor(replyTo)}</strong>:{" "}
              {formatQuotedSnippet(replyTo).slice(0, 96)}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setReplyTo(null)}
            aria-label="Cancel reply"
          >
            <CloseIcon size={13} />
          </button>
        </div>
      ) : null}

      {editingMessage ? (
        <div data-ch-composer-banner="" data-banner-kind="edit">
          <div data-ch-composer-banner-body="">
            <span>
              <strong>Editing message</strong>
              {editingMessage.content
                ? `: ${editingMessage.content.slice(0, 96)}`
                : ""}
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              setEditingMessage(null);
              setText("");
            }}
            aria-label="Cancel edit"
          >
            <CloseIcon size={13} />
          </button>
        </div>
      ) : null}

      {activeError ? (
        <div data-ch-composer-banner="" data-banner-kind="error">
          <span>{activeError}</span>
          <button
            type="button"
            onClick={() => {
              recorder.clearError();
              setValidationError(null);
            }}
            aria-label="Dismiss error"
          >
            <CloseIcon size={13} />
          </button>
        </div>
      ) : null}

      {stagedFiles.length > 0 && recorder.status === "idle" ? (
        <div data-ch-composer-staged="">
          <div data-ch-composer-staged-header="">
            <span>
              {stagedFiles.length} / {maxAttachments} file
              {stagedFiles.length === 1 ? "" : "s"} staged
              {config?.fileSizeLimitBytes
                ? ` (max ${formatBytes(config.fileSizeLimitBytes)} each)`
                : ""}
            </span>
            <button
              type="button"
              data-ch-composer-clear-files=""
              onClick={clearAllStaged}
            >
              Clear all
            </button>
          </div>
          <div data-ch-composer-files="">
            {stagedFiles.map((item) => (
              <div key={item.id} data-ch-composer-file-card="">
                {item.previewUrl ? (
                  <img
                    src={item.previewUrl}
                    alt={item.file.name}
                    data-ch-composer-file-thumb=""
                  />
                ) : (
                  <span data-ch-composer-file-icon="">
                    <PaperclipIcon size={14} />
                  </span>
                )}
                <div data-ch-composer-file-info="">
                  <span data-ch-composer-file-name="">{item.file.name}</span>
                  <span data-ch-composer-file-size="">
                    {formatBytes(item.file.size)}
                  </span>
                </div>
                <button
                  type="button"
                  aria-label={`Remove ${item.file.name}`}
                  onClick={() => removeStagedFile(item.id)}
                >
                  <CloseIcon size={12} />
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {recorder.status !== "idle" ? (
        <div data-ch-voice-recorder="" data-recording-status={recorder.status}>
          <button
            type="button"
            data-ch-voice-cancel=""
            aria-label="Cancel voice recording"
            disabled={isSubmitting}
            onClick={recorder.cancel}
          >
            <TrashIcon size={15} />
          </button>
          <span data-ch-voice-dot="" aria-hidden="true" />
          <span data-ch-voice-timer="">
            {recorder.status === "requesting"
              ? "Requesting mic..."
              : formatVoiceDuration(recorder.durationMs)}
          </span>
          <div data-ch-voice-live-bars="" aria-hidden="true">
            {(recorder.liveWaveform.length > 0
              ? recorder.liveWaveform
              : Array.from({ length: 20 }, () => 14)
            ).map((amp, idx) => (
              <span
                key={idx}
                data-ch-voice-live-bar=""
                style={{ height: `${Math.max(16, Math.min(100, amp))}%` }}
              />
            ))}
          </div>
          <button
            type="button"
            data-ch-composer-submit=""
            aria-label="Send voice note"
            disabled={disabled || isSubmitting || !recorder.isRecording}
            onClick={() => void sendVoiceNote()}
          >
            {isSubmitting || recorder.status === "processing" ? (
              "Sending..."
            ) : (
              <>
                <SendIcon size={14} />
                <span>{sendLabel}</span>
              </>
            )}
          </button>
        </div>
      ) : (
        <div data-ch-composer-row="">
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
          {!editingMessage && !attachmentsDisabled ? (
            <button
              type="button"
              data-ch-composer-attach=""
              aria-label="Attach files"
              disabled={
                disabled || isSubmitting || stagedFiles.length >= maxAttachments
              }
              onClick={() => fileInputRef.current?.click()}
            >
              <PaperclipIcon size={15} />
              {stagedFiles.length > 0 ? (
                <span data-ch-composer-attach-count="">
                  {stagedFiles.length}
                </span>
              ) : null}
            </button>
          ) : null}
          <textarea
            ref={textareaRef}
            data-ch-composer-input=""
            rows={1}
            value={text}
            disabled={disabled || isSubmitting}
            placeholder={computedPlaceholder}
            onChange={(e) => {
              setText(e.target.value);
              if (!editingMessage) notifyTyping();
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
          />
          {showVoiceTrigger ? (
            <button
              type="button"
              data-ch-composer-voice=""
              aria-label="Record voice note"
              disabled={disabled || isSubmitting}
              onClick={() => void recorder.start()}
            >
              <MicIcon size={16} />
            </button>
          ) : (
            <button
              type="submit"
              data-ch-composer-submit=""
              aria-label={editingMessage ? "Save edit" : sendLabel}
              disabled={disabled || isSubmitting || !canSend}
            >
              {editingMessage ? (
                "Save"
              ) : (
                <>
                  <SendIcon size={14} />
                  <span>{sendLabel}</span>
                </>
              )}
            </button>
          )}
        </div>
      )}
    </form>
  );
}

// ---------------------------------------------------------------------------
// Chat.ConnectionBanner (Displaced / Reconnecting / Disconnected)
// ---------------------------------------------------------------------------

export interface ChatConnectionBannerProps extends HTMLAttributes<HTMLDivElement> {
  displacedLabel?: string;
  reconnectingLabel?: string;
  disconnectedByServerLabel?: string;
  disconnectedLabel?: string;
  reconnectButtonLabel?: string;
}

export function ChatConnectionBanner({
  displacedLabel = "Chat was opened on another device or tab.",
  reconnectingLabel = "Reconnecting to chat...",
  disconnectedByServerLabel = "Disconnected by server.",
  disconnectedLabel = "Disconnected from chat.",
  reconnectButtonLabel = "Use here",
  ...rest
}: ChatConnectionBannerProps) {
  const { status, error, reconnect } = useChatStatus();

  if (status === "connected" || status === "idle" || status === "connecting") {
    return null;
  }

  const label =
    status === "displaced"
      ? displacedLabel
      : status === "reconnecting"
        ? reconnectingLabel
        : status === "disconnected_by_server"
          ? error?.message || disconnectedByServerLabel
          : error?.message || disconnectedLabel;

  const canReconnect =
    status === "displaced" ||
    status === "disconnected_by_server" ||
    status === "disconnected";

  return (
    <div
      role="status"
      aria-live="assertive"
      data-ch-connection-banner=""
      data-status={status}
      {...rest}
    >
      <span>{label}</span>
      {canReconnect ? (
        <button
          type="button"
          data-ch-btn-secondary=""
          onClick={() => void reconnect().catch(() => {})}
        >
          {status === "displaced" ? reconnectButtonLabel : "Reconnect"}
        </button>
      ) : null}
    </div>
  );
}

export const Chat = {
  Room: ChatRoomPrimitive,
  ConnectionBanner: ChatConnectionBanner,
  MessageList: ChatMessageListPrimitive,
  Message: ChatMessagePrimitive,
  MessageReplyPreview: ChatMessageReplyPreview,
  MessageAttachments: ChatMessageAttachments,
  ReactionPicker: ChatReactionPicker,
  MessageActions: ChatMessageActions,
  TypingIndicator: ChatTypingIndicator,
  ReadObserver: ChatReadObserver,
  Composer: ChatComposerPrimitive,
};
