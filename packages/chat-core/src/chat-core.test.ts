import { describe, expect, it, vi } from "vitest";
import { ChatHouseError } from "@chathouse/shared";
import { createChatClient, resolveMuteUntilIso } from "./client";
import { BackgroundQueryScheduler } from "./scheduler";
import {
  buildPreviewFromMessage,
  CHAT_TOPICS,
  computeLastMessageReceiptStatus,
  formatUnreadBadge,
  getChatClientStore,
  mergeConversation,
  sortConversationIdsByActivity,
} from "./store";
import { SubscriptionCoordinator } from "./subscriptions";
import { ChannelSyncTracker, MAX_SYNC_PAGES_PER_RECONNECT } from "./sync";
import {
  ACTIVE_EVENT_EXCLUSIONS,
  BACKGROUND_EVENT_EXCLUSIONS,
  INBOX_EVENT_EXCLUSIONS,
  type InternalConversation,
} from "./types";

function makeConversation(
  overrides: Partial<InternalConversation> & { channelId: string },
): InternalConversation {
  return {
    channelType: "group",
    name: `Room ${overrides.channelId}`,
    displayTitle: `Room ${overrides.channelId}`,
    isPublic: false,
    metadata: {},
    createdAt: 1_700_000_000_000,
    otherUser: null,
    lastReceivedMessageId: null,
    lastReadMessageId: null,
    lastMessage: null,
    unreadCount: 0,
    hasUnread: false,
    localReadWatermarkId: null,
    mutedUntil: null,
    ...overrides,
  };
}

describe("SubscriptionCoordinator", () => {
  it("coalesces rapid joins into 100-channel JoinChannels batches and merges exclusions via bitwise AND", async () => {
    vi.useFakeTimers();
    const joinChannel = vi.fn().mockResolvedValue(undefined);
    const joinChannels = vi.fn().mockResolvedValue([]);
    const leaveChannel = vi.fn().mockResolvedValue(undefined);

    const coord = new SubscriptionCoordinator(
      { isConnected: () => true, joinChannel, joinChannels, leaveChannel },
      50,
    );

    const ids = Array.from({ length: 120 }, (_, i) => String(i + 1));
    coord.acquireMany(ids, "background");
    // Channel "1" also gains an active foreground lease -> its exclusions become ACTIVE (all false)
    const releaseActive = coord.acquire("1", "active");

    await vi.advanceTimersByTimeAsync(20);

    // Channel "1" alone has ACTIVE exclusions -> 1 single joinChannel call
    expect(joinChannel).toHaveBeenCalledTimes(1);
    expect(joinChannel).toHaveBeenCalledWith("1", ACTIVE_EVENT_EXCLUSIONS);

    // Remaining 119 channels share BACKGROUND exclusions -> chunked 100 + 19
    expect(joinChannels).toHaveBeenCalledTimes(2);
    expect(joinChannels.mock.calls[0]?.[0]).toHaveLength(100);
    expect(joinChannels.mock.calls[0]?.[1]).toEqual(
      BACKGROUND_EVENT_EXCLUSIONS,
    );
    expect(joinChannels.mock.calls[1]?.[0]).toHaveLength(19);

    // Releasing active lease downgrades channel "1" back to BACKGROUND (not LeaveChannel!)
    releaseActive();
    await vi.advanceTimersByTimeAsync(80);
    expect(leaveChannel).not.toHaveBeenCalled();
    expect(joinChannel).toHaveBeenLastCalledWith(
      "1",
      BACKGROUND_EVENT_EXCLUSIONS,
    );

    coord.destroy();
    vi.useRealTimers();
  });

  it("prevents React StrictMode double-mount churn within the release grace window", async () => {
    vi.useFakeTimers();
    const joinChannel = vi.fn().mockResolvedValue(undefined);
    const joinChannels = vi.fn().mockResolvedValue([]);
    const leaveChannel = vi.fn().mockResolvedValue(undefined);

    const coord = new SubscriptionCoordinator(
      { isConnected: () => true, joinChannel, joinChannels, leaveChannel },
      50,
    );

    const rel1 = coord.acquire("42", "active");
    await vi.advanceTimersByTimeAsync(20);
    expect(joinChannel).toHaveBeenCalledTimes(1);

    // StrictMode unmount + immediate remount within 50ms
    rel1();
    const rel2 = coord.acquire("42", "active");
    await vi.advanceTimersByTimeAsync(100);

    expect(leaveChannel).not.toHaveBeenCalled();
    expect(joinChannel).toHaveBeenCalledTimes(1);

    // Final unmount triggers LeaveChannel after grace window
    rel2();
    await vi.advanceTimersByTimeAsync(100);
    expect(leaveChannel).toHaveBeenCalledWith("42");

    coord.destroy();
    vi.useRealTimers();
  });

  it("enforces ensureJoined barrier and respects per-channel JoinChannelsAck error_code failures", async () => {
    const joinChannel = vi.fn().mockResolvedValue(undefined);
    const joinChannels = vi
      .fn()
      .mockResolvedValue([
        { channelId: "10" },
        { channelId: "11", errorCode: 4003 },
      ]);
    const leaveChannel = vi.fn().mockResolvedValue(undefined);

    const coord = new SubscriptionCoordinator(
      { isConnected: () => true, joinChannel, joinChannels, leaveChannel },
      50,
    );

    // Both channels share the inbox tier -> batched into a single JoinChannels call
    coord.acquireMany(["10", "11"], "inbox");
    expect(INBOX_EVENT_EXCLUSIONS.typing).toBe(false);
    expect(INBOX_EVENT_EXCLUSIONS.presence).toBe(false);
    expect(INBOX_EVENT_EXCLUSIONS.readReceipts).toBe(false);

    // ensureJoined(["10", "11"]) flushes immediately and rejects because channel "11" failed with 4003
    await expect(coord.ensureJoined(["10", "11"])).rejects.toMatchObject({
      code: "AUTH_UNAUTHORIZED",
      protocolCode: 4003,
    });

    // Channel "10" succeeded and is joined; channel "11" was NOT poisoned into serverJoined
    expect(coord.getJoinedChannelIds().has("10")).toBe(true);
    expect(coord.getJoinedChannelIds().has("11")).toBe(false);

    coord.destroy();
  });

  it("auto-expires ephemeral RPC leases acquired by ensureJoined without leaking permanent background leases", async () => {
    vi.useFakeTimers();
    const joinChannel = vi.fn().mockResolvedValue(undefined);
    const joinChannels = vi.fn().mockResolvedValue([]);
    const leaveChannel = vi.fn().mockResolvedValue(undefined);

    const coord = new SubscriptionCoordinator(
      { isConnected: () => true, joinChannel, joinChannels, leaveChannel },
      50,
    );

    await coord.ensureJoined("999");
    expect(coord.getJoinedChannelIds().has("999")).toBe(true);
    expect(leaveChannel).not.toHaveBeenCalled();

    // After ephemeral TTL (5s) + release grace (50ms), the temporary RPC subscription cleans up automatically.
    await vi.advanceTimersByTimeAsync(5_200);
    expect(leaveChannel).toHaveBeenCalledWith("999");
    expect(coord.getJoinedChannelIds().has("999")).toBe(false);

    coord.destroy();
    vi.useRealTimers();
  });
});

describe("BackgroundQueryScheduler", () => {
  it("paces queued queries, coalesces duplicate keys to the real promise, and retries RATE_LIMITED (4001)", async () => {
    vi.useFakeTimers();
    const scheduler = new BackgroundQueryScheduler({
      spacingMs: 50,
      maxRetries: 2,
    });

    let attempts = 0;
    const p1 = scheduler.schedule(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new ChatHouseError({
          code: "RATE_LIMITED",
          message: "Slow down",
          protocolCode: 4001,
        });
      }
      return "ok-1";
    }, "sync:1");

    // Duplicate key returns the real in-flight promise (NOT Promise.resolve(undefined))!
    const p1Dup = scheduler.schedule(async () => "should-not-run", "sync:1");
    const p2 = scheduler.schedule(async () => "ok-2", "sync:2");

    await vi.advanceTimersByTimeAsync(3_000);
    expect(await p1).toBe("ok-1");
    expect(await p1Dup).toBe("ok-1");
    expect(await p2).toBe("ok-2");
    expect(attempts).toBe(2);

    scheduler.destroy();
    vi.useRealTimers();
  });
});

describe("ChannelSyncTracker", () => {
  it("tracks multi-page SyncChannel cursors and resets when ceiling or resetRequired fires", () => {
    const tracker = new ChannelSyncTracker();
    tracker.markHydrated("10", 1_000n);
    tracker.recordHeartbeatPong(2_000n, new Set(["10"]));
    expect(tracker.getCursor("10")).toBe(2_000n);

    tracker.beginSync("10");
    const page1 = tracker.onSyncResponse("10", {
      resetRequired: false,
      syncTimestampMs: 5_000n,
      nextSinceTimestampMs: 3_000n,
      nextCursorMessageId: 99n,
    });
    expect(page1).toEqual({
      action: "next_page",
      sinceTimestampMs: 3_000n,
      cursorMessageId: 99n,
      untilTimestampMs: 5_000n,
    });

    const page2 = tracker.onSyncResponse("10", {
      resetRequired: false,
      syncTimestampMs: 5_000n,
    });
    expect(page2).toEqual({ action: "complete", syncTimestampMs: 5_000n });
    expect(tracker.getCursor("10")).toBe(5_000n);

    // Ceiling test
    tracker.beginSync("10");
    for (let i = 0; i < MAX_SYNC_PAGES_PER_RECONNECT - 1; i++) {
      expect(
        tracker.onSyncResponse("10", {
          resetRequired: false,
          syncTimestampMs: 9_000n,
          nextSinceTimestampMs: BigInt(6_000 + i),
        }).action,
      ).toBe("next_page");
    }
    expect(
      tracker.onSyncResponse("10", {
        resetRequired: false,
        syncTimestampMs: 9_000n,
        nextSinceTimestampMs: 8_999n,
      }),
    ).toEqual({ action: "reset" });
    expect(tracker.getCursor("10")).toBeNull();
  });
});

describe("Chat store selectors & helpers", () => {
  it("sorts conversations by 64-bit lastMessage ID DESC, then createdAt DESC", () => {
    const map: Record<string, InternalConversation> = {
      "1": makeConversation({
        channelId: "1",
        createdAt: 100,
        lastMessage: {
          messageId: "9007199254740993",
          senderId: "u1",
          sender: null,
          previewText: "older big int",
          isDeleted: false,
          attachmentCount: 0,
          createdAt: 200,
        },
      }),
      "2": makeConversation({
        channelId: "2",
        createdAt: 50,
        lastMessage: {
          messageId: "9007199254740995",
          senderId: "u2",
          sender: null,
          previewText: "newer big int",
          isDeleted: false,
          attachmentCount: 0,
          createdAt: 201,
        },
      }),
      "3": makeConversation({
        channelId: "3",
        createdAt: 500,
        lastMessage: null,
      }),
    };

    expect(sortConversationIdsByActivity(map)).toEqual(["2", "1", "3"]);
  });

  it("formats unread badges with overflow sentinel, dot mode, and unknown-config deferral", () => {
    expect(formatUnreadBadge(0, false, 99)).toEqual({ kind: "none" });
    expect(formatUnreadBadge(10, true, null)).toEqual({ kind: "dot" });
    expect(formatUnreadBadge(1, true, 0)).toEqual({ kind: "dot" });
    expect(formatUnreadBadge(12, true, 99)).toEqual({
      kind: "count",
      label: "12",
    });
    expect(formatUnreadBadge(10, true, 9)).toEqual({
      kind: "count",
      label: "9+",
    });
    expect(formatUnreadBadge(100, true, 99)).toEqual({
      kind: "count",
      label: "99+",
    });
  });

  it("reconciles localReadWatermarkId across stale hydration, offline unreads, and multi-device reads", () => {
    const prev = makeConversation({
      channelId: "1",
      unreadCount: 0,
      hasUnread: false,
      localReadWatermarkId: "500",
      lastReadMessageId: "500",
      lastMessageSource: "live",
      lastMessage: {
        messageId: "500",
        senderId: "u1",
        sender: null,
        previewText: "fresh",
        isDeleted: false,
        attachmentCount: 0,
        createdAt: 500,
      },
    });
    const stale = makeConversation({
      channelId: "1",
      unreadCount: 3,
      hasUnread: true,
      lastMessageSource: "hydrated",
      lastMessage: {
        messageId: "400",
        senderId: "u1",
        sender: null,
        previewText: "stale",
        isDeleted: false,
        attachmentCount: 0,
        createdAt: 400,
      },
    });

    // 1. Stale hydration (msg 400 <= localReadWatermarkId 500) preserves unread=0.
    const mergedStale = mergeConversation(prev, stale);
    expect(mergedStale.lastMessage?.messageId).toBe("500");
    expect(mergedStale.unreadCount).toBe(0);
    expect(mergedStale.hasUnread).toBe(false);

    // 2. Reconnect hydration with newer offline messages (msg 600 > 500) surfaces real unread count!
    const offlineNew = makeConversation({
      channelId: "1",
      unreadCount: 2,
      hasUnread: true,
      lastMessageSource: "hydrated",
      lastMessage: {
        messageId: "600",
        senderId: "u2",
        sender: null,
        previewText: "while offline",
        isDeleted: false,
        attachmentCount: 0,
        createdAt: 600,
      },
    });
    const mergedOffline = mergeConversation(prev, offlineNew);
    expect(mergedOffline.lastMessage?.messageId).toBe("600");
    expect(mergedOffline.unreadCount).toBe(2);
    expect(mergedOffline.hasUnread).toBe(true);

    // 3. Multi-device read (other device read msg 600) clears unread badge even when local had unreads.
    const multiDeviceRead = makeConversation({
      channelId: "1",
      unreadCount: 0,
      hasUnread: false,
      lastReadMessageId: "600",
      lastMessageSource: "hydrated",
      lastMessage: {
        messageId: "600",
        senderId: "u2",
        sender: null,
        previewText: "while offline",
        isDeleted: false,
        attachmentCount: 0,
        createdAt: 600,
      },
    });
    const mergedOtherDevice = mergeConversation(mergedOffline, multiDeviceRead);
    expect(mergedOtherDevice.unreadCount).toBe(0);
    expect(mergedOtherDevice.hasUnread).toBe(false);
  });

  it("truncates multi-codepoint emoji previews safely without UTF-16 lone surrogate splits", () => {
    const emoji = "👨‍👩‍👧‍👦";
    const preview = buildPreviewFromMessage(
      {
        id: "100",
        channelId: "1",
        senderId: "u1",
        content: emoji.repeat(200),
        createdAt: 100,
        editedAt: null,
        deletedAt: null,
        attachments: [],
        metadata: {},
        replyToId: null,
        forwardedFrom: null,
      },
      null,
    );
    expect(preview.previewText.endsWith("…")).toBe(true);
    // Must not contain any lone surrogate code units or split ZWJ emoji clusters.
    const withoutValidPairs = preview.previewText.replace(
      /[\uD800-\uDBFF][\uDC00-\uDFFF]/g,
      "",
    );
    expect(/[\uD800-\uDFFF]/.test(withoutValidPairs)).toBe(false);
    expect(preview.previewText).toBe(`${emoji.repeat(159)}…`);
  });

  it("ignores temporary optimistic IDs safely in markChannelRead without throwing", async () => {
    const client = createChatClient({
      baseUrl: "https://chat.test",
      session: { token: "tok" },
      options: { autoConnect: false, autoJoinConversationsInBackground: false },
    });
    await expect(
      client.markChannelRead("10", "550e8400-e29b-41d4-a716-446655440000"),
    ).resolves.toBeUndefined();
    expect(
      getChatClientStore(client).getState().watermarksByChannel["10"],
    ).toBeUndefined();
    client.destroy();
  });

  it("computes DM receipt status and mute duration shorthands", () => {
    const dm = makeConversation({
      channelId: "9",
      channelType: "dm",
      otherUser: {
        userId: "peer",
        displayName: "Peer",
        avatarUrl: null,
        joinedAt: 1,
        isOnline: true,
        lastReceivedMessageId: "200",
        lastReadMessageId: "200",
      },
      lastMessage: {
        messageId: "200",
        senderId: "me",
        sender: null,
        previewText: "hi",
        isDeleted: false,
        attachmentCount: 0,
        createdAt: 200,
      },
    });
    expect(computeLastMessageReceiptStatus(dm, "me")).toBe("read");
    expect(resolveMuteUntilIso("1h", 1_700_000_000_000)).toBe(
      new Date(1_700_003_600_000).toISOString(),
    );
    expect(resolveMuteUntilIso("forever", 0)).toBe("9999-12-31T23:59:59.000Z");
  });

  it("exposes public framework-agnostic state getters and subscribe() on ChatClient", () => {
    const client = createChatClient({
      baseUrl: "https://chat.test",
      userId: "me",
      session: { token: "tok" },
      options: { autoConnect: false, autoJoinConversationsInBackground: false },
    });

    const listener = vi.fn();
    const unsub = client.subscribe(listener);

    getChatClientStore(client).update(
      ["conversations", "messages:10", "presence:10", "typing:10"],
      (s) => ({
        ...s,
        conversationsById: {
          "10": makeConversation({ channelId: "10", name: "Support" }),
        },
        sortedConversationIds: ["10"],
        presenceByChannel: {
          "10": { onlineCount: 2, knownOnline: { alice: true } },
        },
        typingByChannel: { "10": { alice: Date.now() + 3_000 } },
        timelines: {
          "10": {
            messageIds: ["501"],
            optimisticIds: [],
            olderCursor: null,
            newerCursor: null,
            hasOlder: false,
            hasNewer: false,
            isLoading: false,
            isLoadingOlder: false,
            isLoadingNewer: false,
            isSyncing: false,
            initialized: true,
            attempted: true,
            error: null,
          },
        },
        messagesById: {
          "501": {
            id: "501",
            channelId: "10",
            senderId: "alice",
            content: "Hello vanilla JS!",
            createdAt: 1_700_000_000_000,
            editedAt: null,
            deletedAt: null,
            attachments: [],
            metadata: {},
            replyToId: null,
            forwardedFrom: null,
          },
        },
      }),
    );

    expect(listener).toHaveBeenCalledTimes(1);
    expect(client.getConversations()).toHaveLength(1);
    expect(client.getConversation("10")?.name).toBe("Support");
    expect(client.getMessages("10")[0]?.content).toBe("Hello vanilla JS!");
    expect(client.getPresence("10")).toEqual({
      onlineCount: 2,
      knownOnline: { alice: true },
    });
    expect(client.getTypingUsers("10")[0]?.userId).toBe("alice");

    unsub();
    client.destroy();
  });

  it("does not mutate unread state or poison read watermarks when markChannelRead runs offline", async () => {
    const client = createChatClient({
      baseUrl: "https://mock.chathouse.local",
      session: { token: "tok" },
      userId: "me",
      options: { autoConnect: false, autoJoinConversationsInBackground: false },
      platform: { fetch: async () => new Response("{}", { status: 200 }) },
    });

    getChatClientStore(client).update([CHAT_TOPICS.conversations], (s) => ({
      ...s,
      conversationsById: {
        "10": {
          channelId: "10",
          channelType: "dm",
          name: null,
          displayTitle: "Alice",
          isPublic: false,
          metadata: {},
          createdAt: 1_700_000_000_000,
          otherUser: null,
          lastReceivedMessageId: null,
          lastReadMessageId: "400",
          lastMessage: {
            messageId: "500",
            senderId: "alice",
            sender: null,
            previewText: "Ping",
            isDeleted: false,
            attachmentCount: 0,
            createdAt: 1_700_000_001_000,
          },
          unreadCount: 1,
          hasUnread: true,
          mutedUntil: null,
        },
      },
      sortedConversationIds: ["10"],
    }));

    await client.markChannelRead("10", "500");

    const conv = client.getConversation("10");
    expect(conv?.unreadCount).toBe(1);
    expect(conv?.lastReadMessageId).toBe("400");
    expect(
      getChatClientStore(client).getState().watermarksByChannel["10"]
        ?.myReadMessageId ?? null,
    ).toBeNull();

    client.destroy();
  });
});
