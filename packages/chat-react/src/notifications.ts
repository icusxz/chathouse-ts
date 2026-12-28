import { useCallback, useEffect, useRef, useState } from "react";
import { summarizeAttachments } from "@chathouse/shared";
import type { ChatMessage, Conversation } from "@chathouse/chat-core";
import { getChatClientStore } from "@chathouse/chat-core/internal";
import { useChatClient } from "./context";

export type NotificationPermissionState =
  "default" | "granted" | "denied" | "unsupported";

const DEFAULT_STORAGE_KEY = "chathouse:notifications:enabled";

export interface UseChatNotificationsOptions {
  /**
   * Optional controlled enabled state. When omitted, the hook manages and persists
   * its own `isEnabled` preference (controlled via `toggle()` / `setEnabled()`).
   */
  enabled?: boolean;
  /** Initial preference when uncontrolled (default `true`). */
  defaultEnabled?: boolean;
  /** `localStorage` key used when uncontrolled (pass `null` to disable persistence). */
  storageKey?: string | null;
  /** Currently visible channel ID (suppresses & auto-dismisses notifications when visible & at bottom). */
  activeChannelId?: string | null;
  /** Whether the user is currently scrolled to the bottom of `activeChannelId` (default `true`). */
  isAtBottom?: boolean;
  /** Custom click handler when the user clicks a browser notification. */
  onNotificationClick?: (channelId: string, message: ChatMessage) => void;
  /** Optional custom formatter for title & body. */
  format?: (
    message: ChatMessage,
    conversation: Conversation | undefined,
  ) => { title: string; body: string; icon?: string };
}

export interface UseChatNotificationsResult {
  permission: NotificationPermissionState;
  /** Effective user preference (in uncontrolled mode, persisted across reloads). */
  isEnabled: boolean;
  /** True when permission is `"granted"` and notifications are enabled. */
  isActive: boolean;
  setEnabled: (enabled: boolean) => void;
  /** Requests permission if `"default"`, otherwise toggles `isEnabled`. */
  toggle: () => Promise<void>;
  requestPermission: () => Promise<NotificationPermissionState>;
  /** Dismisses any open browser notifications for a specific channel. */
  dismissChannel: (channelId: string) => void;
  /** Dismisses all open browser notifications spawned by this hook. */
  dismissAll: () => void;
}

function getBrowserNotificationPermission(): NotificationPermissionState {
  if (
    typeof globalThis === "undefined" ||
    typeof globalThis.Notification === "undefined"
  ) {
    return "unsupported";
  }
  return globalThis.Notification.permission;
}

function readStoredEnabled(key: string | null, fallback: boolean): boolean {
  if (!key || typeof globalThis === "undefined") return fallback;
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw === "false") return false;
    if (raw === "true") return true;
  } catch {
    // Ignore storage access errors in restricted browsing modes
  }
  return fallback;
}

function writeStoredEnabled(key: string | null, value: boolean): void {
  if (!key || typeof globalThis === "undefined") return;
  try {
    globalThis.localStorage?.setItem(key, value ? "true" : "false");
  } catch {
    // Ignore storage access errors
  }
}

function isDocumentVisibleAndFocused(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.visibilityState === "visible" &&
    (typeof document.hasFocus !== "function" || document.hasFocus())
  );
}

/**
 * Opt-in browser Web Notification hook for incoming Cloud Chat messages.
 *
 * Automatically suppresses notifications for:
 * - The current user's own messages
 * - Muted channels (`conversation.mutedUntil > Date.now()`)
 * - The active visible channel when the window is focused and scrolled to the bottom
 *
 * Also tracks active `Notification` handles and automatically dismisses them when the
 * user switches into that channel, refocuses the window, disables notifications, or unmounts.
 * Safely degrades to a no-op on SSR and React Native where `Notification` is absent.
 */
export function useChatNotifications(
  options?: UseChatNotificationsOptions,
): UseChatNotificationsResult {
  const client = useChatClient();
  const storageKey =
    options?.storageKey === undefined
      ? DEFAULT_STORAGE_KEY
      : options.storageKey;
  const defaultEnabled = options?.defaultEnabled ?? true;

  const [permission, setPermission] = useState<NotificationPermissionState>(
    getBrowserNotificationPermission,
  );
  const [internalEnabled, setInternalEnabled] = useState<boolean>(() =>
    readStoredEnabled(storageKey, defaultEnabled),
  );

  const isControlled = options?.enabled !== undefined;
  const isEnabled = isControlled ? Boolean(options?.enabled) : internalEnabled;

  const optionsRef = useRef(options);
  optionsRef.current = options;
  const isEnabledRef = useRef(isEnabled);
  isEnabledRef.current = isEnabled;

  const activeByChannelRef = useRef<Map<string, Set<Notification>>>(new Map());

  const dismissChannel = useCallback((channelId: string) => {
    const set = activeByChannelRef.current.get(channelId);
    if (!set) return;
    activeByChannelRef.current.delete(channelId);
    for (const notif of set) {
      try {
        notif.close();
      } catch {
        // Ignore close errors
      }
    }
  }, []);

  const dismissAll = useCallback(() => {
    for (const set of activeByChannelRef.current.values()) {
      for (const notif of set) {
        try {
          notif.close();
        } catch {
          // Ignore close errors
        }
      }
    }
    activeByChannelRef.current.clear();
  }, []);

  const setEnabled = useCallback(
    (next: boolean) => {
      if (!isControlled) {
        setInternalEnabled(next);
        writeStoredEnabled(storageKey, next);
      }
      if (!next) {
        dismissAll();
      }
    },
    [isControlled, storageKey, dismissAll],
  );

  const requestPermission =
    useCallback(async (): Promise<NotificationPermissionState> => {
      if (
        typeof globalThis === "undefined" ||
        typeof globalThis.Notification === "undefined"
      ) {
        return "unsupported";
      }
      const next = await globalThis.Notification.requestPermission();
      setPermission(next);
      return next;
    }, []);

  const toggle = useCallback(async () => {
    const current = getBrowserNotificationPermission();
    setPermission(current);
    if (current === "unsupported" || current === "denied") return;
    if (current === "default") {
      const next = await requestPermission();
      if (next === "granted") {
        setEnabled(true);
      }
      return;
    }
    setEnabled(!isEnabledRef.current);
  }, [requestPermission, setEnabled]);

  // Auto-dismiss active channel notifications when entering that channel at the bottom.
  useEffect(() => {
    const activeId = options?.activeChannelId;
    if (!activeId) return;
    if ((options?.isAtBottom ?? true) && isDocumentVisibleAndFocused()) {
      dismissChannel(activeId);
    }
  }, [options?.activeChannelId, options?.isAtBottom, dismissChannel]);

  // Sync permission & dismiss active channel notifications on visibility / window focus.
  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined")
      return;

    const handleReturn = () => {
      setPermission(getBrowserNotificationPermission());
      const opts = optionsRef.current;
      if (
        opts?.activeChannelId &&
        (opts.isAtBottom ?? true) &&
        isDocumentVisibleAndFocused()
      ) {
        dismissChannel(opts.activeChannelId);
      }
    };

    document.addEventListener("visibilitychange", handleReturn);
    window.addEventListener("focus", handleReturn);
    return () => {
      document.removeEventListener("visibilitychange", handleReturn);
      window.removeEventListener("focus", handleReturn);
      dismissAll();
    };
  }, [dismissChannel, dismissAll]);

  useEffect(() => {
    if (!isEnabled) {
      dismissAll();
      return;
    }
    if (
      typeof globalThis === "undefined" ||
      typeof globalThis.Notification === "undefined"
    ) {
      return;
    }

    return client.on("message:received", ({ message, channelId }) => {
      if (!isEnabledRef.current) return;
      if (globalThis.Notification.permission !== "granted") return;
      if (message.isMine || message.isDeleted) return;

      const opts = optionsRef.current;
      const state = getChatClientStore(client).getState();
      const conv = state.conversationsById[channelId];

      if (conv?.mutedUntil && conv.mutedUntil > Date.now()) return;

      const viewingSameChannel =
        isDocumentVisibleAndFocused() &&
        opts?.activeChannelId === channelId &&
        (opts?.isAtBottom ?? true);

      if (viewingSameChannel) return;

      const hideBody = state.config?.pushHideMessageBody ?? false;
      const senderLabel = message.sender?.displayName || message.senderId;
      const attachmentSummary =
        message.attachments.length > 0
          ? summarizeAttachments(message.attachments)
          : "";

      let defaultBody = "New message";
      if (!hideBody) {
        if (message.content) {
          defaultBody =
            conv?.channelType === "group"
              ? `${senderLabel}: ${message.content}`
              : message.content;
        } else if (attachmentSummary) {
          const lower = attachmentSummary.toLowerCase();
          const sentPhrase =
            lower === "photo"
              ? "Sent a photo"
              : lower === "voice message"
                ? "Sent a voice message"
                : `Sent ${attachmentSummary}`;
          defaultBody =
            conv?.channelType === "group"
              ? `${senderLabel}: ${sentPhrase}`
              : sentPhrase;
        }
      }

      const formatted = opts?.format
        ? opts.format(message, conv)
        : {
            title: conv?.displayTitle || senderLabel,
            body: defaultBody,
            icon:
              message.sender?.avatarUrl ??
              conv?.otherUser?.avatarUrl ??
              undefined,
          };

      try {
        const notif = new globalThis.Notification(formatted.title, {
          body: formatted.body,
          icon: formatted.icon,
          tag: `chathouse:${channelId}`,
        });

        let set = activeByChannelRef.current.get(channelId);
        if (!set) {
          set = new Set();
          activeByChannelRef.current.set(channelId, set);
        }
        set.add(notif);

        const cleanupHandle = () => {
          const bucket = activeByChannelRef.current.get(channelId);
          if (!bucket) return;
          bucket.delete(notif);
          if (bucket.size === 0) activeByChannelRef.current.delete(channelId);
        };

        notif.onclose = cleanupHandle;
        notif.onclick = () => {
          if (typeof window !== "undefined") window.focus();
          opts?.onNotificationClick?.(channelId, message);
          notif.close();
          cleanupHandle();
        };
      } catch {
        // Ignore platform Notification constructor errors (e.g. mobile web requiring ServiceWorker)
      }
    });
  }, [client, isEnabled, dismissAll]);

  return {
    permission,
    isEnabled,
    isActive: permission === "granted" && isEnabled,
    setEnabled,
    toggle,
    requestPermission,
    dismissChannel,
    dismissAll,
  };
}
