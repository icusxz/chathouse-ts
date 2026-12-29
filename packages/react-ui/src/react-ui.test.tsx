import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatClient } from "@chathouse/chat-core";
import {
  CHAT_TOPICS,
  createEmptyTimeline,
  getChatClientStore,
  sortConversationIdsByActivity,
} from "@chathouse/chat-core/internal";
import { ChatProvider } from "@chathouse/chat-react";
import { createThreadsClient } from "@chathouse/threads-core";
import {
  createEmptyBranch,
  getThreadsClientStore,
  makeBranchKey,
  THREADS_TOPICS,
} from "@chathouse/threads-core/internal";
import { ThreadsProvider } from "@chathouse/threads-react";
import { ChatApp, ThreadView } from "./index";

afterEach(cleanup);

describe("@chathouse/react-ui drop-in components", () => {
  it("renders ChatApp inbox and room messages cleanly", () => {
    const client = createChatClient({
      baseUrl: "https://mock.chathouse.local",
      session: { token: "tok" },
      userId: "me",
      options: {
        autoConnect: false,
        autoJoinConversationsInBackground: false,
        tabHiddenDowngradeDelayMs: 0,
      },
      platform: { fetch: async () => new Response("{}", { status: 200 }) },
    });

    getChatClientStore(client).update(
      [CHAT_TOPICS.conversations, CHAT_TOPICS.messages("10")],
      (s) => {
        const conversationsById = {
          "10": {
            channelId: "10",
            channelType: "group" as const,
            name: "General",
            displayTitle: "General",
            isPublic: true,
            metadata: {},
            createdAt: 1_700_000_000_000,
            otherUser: null,
            lastReceivedMessageId: null,
            lastReadMessageId: null,
            lastMessage: null,
            unreadCount: 0,
            hasUnread: false,
            mutedUntil: null,
          },
        };
        const tl = createEmptyTimeline();
        tl.initialized = true;
        tl.messageIds = ["101"];
        return {
          ...s,
          conversationsById,
          sortedConversationIds:
            sortConversationIdsByActivity(conversationsById),
          inbox: { ...s.inbox, initialized: true },
          timelines: { "10": tl },
          messagesById: {
            "101": {
              id: "101",
              channelId: "10",
              senderId: "alice",
              content: "Hello from ChatRoom!",
              createdAt: 1_700_000_001_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
          },
        };
      },
    );

    render(
      <ChatProvider client={client}>
        <ChatApp initialChannelId="10" />
      </ChatProvider>,
    );

    expect(screen.getAllByText("General").length).toBeGreaterThan(0);
    expect(screen.getByText("Hello from ChatRoom!")).toBeTruthy();

    client.destroy();
  });

  it("renders ThreadView header and comments cleanly", () => {
    const client = createThreadsClient({
      baseUrl: "https://mock-threads.chathouse.local",
      session: { token: "tok" },
      userId: "me",
      options: { autoBootstrap: false, autoHydrateVotes: false },
      platform: { fetch: async () => new Response("{}", { status: 200 }) },
    });

    const bKey = makeBranchKey("post-1", null, "hot");
    getThreadsClientStore(client).update(
      [THREADS_TOPICS.thread("post-1"), THREADS_TOPICS.branch(bKey)],
      (s) => {
        const branch = createEmptyBranch("post-1", null, "hot");
        branch.commentIds = ["c1"];
        branch.total = 1;
        branch.initialized = true;
        return {
          ...s,
          threadsById: {
            "post-1": {
              id: "post-1",
              title: "Launch Announcement",
              subtitle: "Share your feedback",
              body: null,
              isLocked: false,
              isArchived: false,
              maxDepth: 6,
              commentCount: 1,
              attachments: [],
              metadata: {},
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z",
            },
          },
          commentsById: {
            c1: {
              id: "c1",
              threadId: "post-1",
              parentId: null,
              depth: 0,
              authorId: "alice",
              body: "Looks super clean!",
              attachments: [],
              upvotes: 7,
              downvotes: 0,
              replyCount: 0,
              isPinned: false,
              isEdited: false,
              isDeleted: false,
              metadata: {},
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z",
            },
          },
          branchesByKey: { [bKey]: branch },
        };
      },
    );

    render(
      <ThreadsProvider client={client}>
        <ThreadView threadId="post-1" />
      </ThreadsProvider>,
    );

    expect(screen.getByText("Launch Announcement")).toBeTruthy();
    expect(screen.getByText("Looks super clean!")).toBeTruthy();

    client.destroy();
  });

  it("shows ConnectionBanner when displaced and does not eagerly fetch file attachments", () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    const client = createChatClient({
      baseUrl: "https://mock.chathouse.local",
      session: { token: "tok" },
      userId: "me",
      options: {
        autoConnect: false,
        autoJoinConversationsInBackground: false,
        tabHiddenDowngradeDelayMs: 0,
      },
      platform: { fetch: fetchSpy as typeof fetch },
    });

    getChatClientStore(client).update(
      [CHAT_TOPICS.connection, CHAT_TOPICS.messages("10")],
      (s) => {
        const tl = createEmptyTimeline();
        tl.initialized = true;
        tl.attempted = true;
        tl.messageIds = ["102"];
        return {
          ...s,
          connection: { status: "displaced", latencyMs: null, error: null },
          timelines: { "10": tl },
          messagesById: {
            "102": {
              id: "102",
              channelId: "10",
              senderId: "alice",
              content: "Here is the archive",
              createdAt: 1_700_000_002_000,
              editedAt: null,
              deletedAt: null,
              attachments: [
                {
                  objectKey: "1/10/999",
                  filename: "big-report.pdf",
                  contentType: "application/pdf",
                  sizeBytes: 25 * 1024 * 1024,
                  kind: "file",
                },
              ],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
          },
        };
      },
    );

    render(
      <ChatProvider client={client}>
        <ChatApp initialChannelId="10" />
      </ChatProvider>,
    );

    expect(screen.getByText(/another device/i)).toBeTruthy();
    expect(screen.getByText(/big-report\.pdf/)).toBeTruthy();
    // Document attachment MUST NOT trigger eager fetch on mount!
    expect(fetchSpy).not.toHaveBeenCalled();

    client.destroy();
  });

  it("shows voice record trigger by default when supported and hides it when enableVoiceRecording={false}", () => {
    const origMR = globalThis.MediaRecorder;
    const origDevices = navigator.mediaDevices;
    (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder =
      class {
        static isTypeSupported = () => true;
      };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [] }) },
    });

    const client = createChatClient({
      baseUrl: "https://mock.chathouse.local",
      session: { token: "tok" },
      userId: "me",
      options: {
        autoConnect: false,
        autoJoinConversationsInBackground: false,
        tabHiddenDowngradeDelayMs: 0,
      },
      platform: { fetch: async () => new Response("{}", { status: 200 }) },
    });

    try {
      const { rerender } = render(
        <ChatProvider client={client}>
          <ChatApp initialChannelId="10" />
        </ChatProvider>,
      );
      expect(
        screen.getByRole("button", { name: "Record voice note" }),
      ).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

      // Typing text swaps the right-hand slot mutually exclusively from Mic -> Send!
      const input = screen.getByPlaceholderText("Type a message...");
      fireEvent.change(input, { target: { value: "Hello!" } });
      expect(
        screen.queryByRole("button", { name: "Record voice note" }),
      ).toBeNull();
      expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();

      fireEvent.change(input, { target: { value: "" } });
      expect(
        screen.getByRole("button", { name: "Record voice note" }),
      ).toBeTruthy();

      rerender(
        <ChatProvider client={client}>
          <ChatApp initialChannelId="10" enableVoiceRecording={false} />
        </ChatProvider>,
      );
      expect(
        screen.queryByRole("button", { name: "Record voice note" }),
      ).toBeNull();
      expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    } finally {
      client.destroy();
      (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder =
        origMR;
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: origDevices,
      });
    }
  });

  it("supports 1-click reply, attachment/unavailable reply previews, jump-to-parent highlight, and inbox typing + prefixes", () => {
    const client = createChatClient({
      baseUrl: "https://mock.chathouse.local",
      session: { token: "tok" },
      userId: "me",
      options: {
        autoConnect: false,
        autoJoinConversationsInBackground: false,
        tabHiddenDowngradeDelayMs: 0,
      },
      platform: { fetch: async () => new Response("{}", { status: 200 }) },
    });

    getChatClientStore(client).update(
      [
        CHAT_TOPICS.conversations,
        CHAT_TOPICS.messages("10"),
        CHAT_TOPICS.typing("20"),
      ],
      (s) => {
        const conversationsById = {
          "10": {
            channelId: "10",
            channelType: "dm" as const,
            name: null,
            displayTitle: "Alice",
            isPublic: false,
            metadata: {},
            createdAt: 1_700_000_000_000,
            otherUser: {
              userId: "alice",
              displayName: "Alice",
              avatarUrl: null,
              isOnline: false,
              joinedAt: 1_700_000_000_000,
              lastReceivedMessageId: null,
              lastReadMessageId: null,
            },
            lastReceivedMessageId: null,
            lastReadMessageId: null,
            lastMessage: {
              messageId: "202",
              senderId: "me",
              sender: null,
              previewText: "See you soon",
              isDeleted: false,
              attachmentCount: 0,
              createdAt: 1_700_000_005_000,
            },
            unreadCount: 0,
            hasUnread: false,
            mutedUntil: null,
          },
          "20": {
            channelId: "20",
            channelType: "dm" as const,
            name: null,
            displayTitle: "Bob",
            isPublic: false,
            metadata: {},
            createdAt: 1_700_000_000_000,
            otherUser: {
              userId: "bob",
              displayName: "Bob",
              avatarUrl: null,
              isOnline: true,
              joinedAt: 1_700_000_000_000,
              lastReceivedMessageId: null,
              lastReadMessageId: null,
            },
            lastReceivedMessageId: null,
            lastReadMessageId: null,
            lastMessage: null,
            unreadCount: 0,
            hasUnread: false,
            mutedUntil: null,
          },
        };
        const tl = createEmptyTimeline();
        tl.initialized = true;
        tl.messageIds = ["201", "202", "203"];
        return {
          ...s,
          conversationsById,
          sortedConversationIds:
            sortConversationIdsByActivity(conversationsById),
          inbox: { ...s.inbox, initialized: true },
          typingByChannel: { "20": { bob: Date.now() + 5_000 } },
          timelines: { "10": tl },
          messagesById: {
            "201": {
              id: "201",
              channelId: "10",
              senderId: "alice",
              content: "",
              createdAt: 1_700_000_001_000,
              editedAt: null,
              deletedAt: null,
              attachments: [
                {
                  objectKey: "1/10/img1",
                  filename: "sunset.jpg",
                  contentType: "image/jpeg",
                  sizeBytes: 120_000,
                  kind: "image",
                },
              ],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
            "202": {
              id: "202",
              channelId: "10",
              senderId: "me",
              content: "Nice photo!",
              createdAt: 1_700_000_002_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: "201",
              forwardedFrom: null,
            },
            "203": {
              id: "203",
              channelId: "10",
              senderId: "alice",
              content: "Reply to purged parent",
              createdAt: 1_700_000_003_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: "999999",
              forwardedFrom: null,
            },
          },
        };
      },
    );

    const onSelect = vi.fn();
    const { container } = render(
      <ChatProvider client={client}>
        <ChatApp channelId="10" onSelectChannel={onSelect} />
      </ChatProvider>,
    );

    // Inbox displays "You: " prefix for own tail message and live "typing..." for Bob's channel.
    expect(screen.getByText("You: See you soon")).toBeTruthy();
    expect(screen.getByText("typing...")).toBeTruthy();

    // Unavailable parent renders explicit fallback rather than disappearing.
    expect(screen.getByText("Original message unavailable")).toBeTruthy();

    // Attachment-only reply parent summarizes as "Photo" and clicking jumps + highlights msg 201.
    const quoteBtn = screen.getByRole("button", { name: /Photo/i });
    fireEvent.click(quoteBtn);
    const parentArticle = container.querySelector(
      '[data-ch-message][data-message-id="201"]',
    );
    expect(parentArticle?.getAttribute("data-highlighted")).toBe("true");

    // 1-click Reply button opens reply banner with "Reply to ..." placeholder.
    const replyButtons = screen.getAllByRole("button", { name: "Reply" });
    fireEvent.click(replyButtons[1]!);
    expect(screen.getByPlaceholderText("Reply to You...")).toBeTruthy();

    // Mobile Back button clears controlled selection via onSelectChannel(null).
    fireEvent.click(
      screen.getByRole("button", { name: "Back to conversations" }),
    );
    expect(onSelect).toHaveBeenCalledWith(null, undefined);

    client.destroy();
  });

  it("renders Forwarded indicator and hides mic button when attachmentsLimitPerMessage is 0", () => {
    const origMR = globalThis.MediaRecorder;
    const origDevices = navigator.mediaDevices;
    (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder =
      class {
        static isTypeSupported = () => true;
      };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [] }) },
    });

    const client = createChatClient({
      baseUrl: "https://mock.chathouse.local",
      session: { token: "tok" },
      userId: "me",
      options: {
        autoConnect: false,
        autoJoinConversationsInBackground: false,
        tabHiddenDowngradeDelayMs: 0,
      },
      platform: { fetch: async () => new Response("{}", { status: 200 }) },
    });

    getChatClientStore(client).update(
      [CHAT_TOPICS.config, CHAT_TOPICS.messages("10")],
      (s) => {
        const tl = createEmptyTimeline();
        tl.initialized = true;
        tl.messageIds = ["301"];
        return {
          ...s,
          config: {
            unreadCountCap: 99,
            fileSizeLimitBytes: 10_485_760,
            metadataLimitBytes: 4_096,
            attachmentsLimitPerMessage: 0,
            retentionLimitDays: null,
            maxFrameSizeBytes: 65_536,
            maxConnectionsPerUser: 5,
            attachmentTypeAllowlist: ["*/*"],
            messageEditWindowSeconds: null,
            messageDeleteWindowSeconds: null,
            presenceEnabled: true,
            typingIndicatorsEnabled: true,
            dmCreationEnabled: true,
            groupCreationEnabled: true,
            dmDeletionEnabled: false,
            pushEnabled: false,
            pushHideMessageBody: false,
            typingTimeoutMillis: 3_000,
            presenceHeartbeatIntervalMillis: 25_000,
            presenceTimeoutMillis: 60_000,
          },
          timelines: { "10": tl },
          messagesById: {
            "301": {
              id: "301",
              channelId: "10",
              senderId: "alice",
              content: "Pass this along",
              createdAt: 1_700_000_001_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: { channelId: "5", messageId: "99" },
            },
          },
        };
      },
    );

    try {
      const { container } = render(
        <ChatProvider client={client}>
          <ChatApp initialChannelId="10" />
        </ChatProvider>,
      );

      expect(screen.getByText("Forwarded")).toBeTruthy();
      expect(
        container
          .querySelector('[data-ch-message][data-message-id="301"]')
          ?.getAttribute("data-forwarded"),
      ).toBe("true");
      expect(
        screen.queryByRole("button", { name: "Record voice note" }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: "Attach files" })).toBeNull();
    } finally {
      client.destroy();
      (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder =
        origMR;
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: origDevices,
      });
    }
  });

  it("slides right to reply on both own and incoming messages, cancels if dragged back, and highlights Online status in header", () => {
    const client = createChatClient({
      baseUrl: "https://mock.chathouse.local",
      session: { token: "tok" },
      userId: "me",
      options: {
        autoConnect: false,
        autoJoinConversationsInBackground: false,
        tabHiddenDowngradeDelayMs: 0,
      },
      platform: { fetch: async () => new Response("{}", { status: 200 }) },
    });

    getChatClientStore(client).update(
      [CHAT_TOPICS.conversations, CHAT_TOPICS.messages("10")],
      (s) => {
        const conversationsById = {
          "10": {
            channelId: "10",
            channelType: "dm" as const,
            name: null,
            displayTitle: "Emma",
            isPublic: false,
            metadata: {},
            createdAt: 1_700_000_000_000,
            otherUser: {
              userId: "emma",
              displayName: "Emma",
              avatarUrl: null,
              isOnline: true,
              joinedAt: 1_700_000_000_000,
              lastReceivedMessageId: null,
              lastReadMessageId: null,
            },
            lastReceivedMessageId: null,
            lastReadMessageId: null,
            lastMessage: null,
            unreadCount: 0,
            hasUnread: false,
            mutedUntil: null,
          },
        };
        const tl = createEmptyTimeline();
        tl.initialized = true;
        tl.messageIds = ["401", "402"];
        return {
          ...s,
          conversationsById,
          sortedConversationIds:
            sortConversationIdsByActivity(conversationsById),
          inbox: { ...s.inbox, initialized: true },
          timelines: { "10": tl },
          messagesById: {
            "401": {
              id: "401",
              channelId: "10",
              senderId: "emma",
              content: "Hi there!",
              createdAt: 1_700_000_001_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
            "402": {
              id: "402",
              channelId: "10",
              senderId: "me",
              content: "My own message",
              createdAt: 1_700_000_002_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
          },
        };
      },
    );

    const { container } = render(
      <ChatProvider client={client}>
        <ChatApp initialChannelId="10" />
      </ChatProvider>,
    );

    // Room header marks "Online" subtitle with data-online="true" and renders peer presence dot.
    const subtitle = container.querySelector(".ch-room-subtitle");
    expect(subtitle?.textContent).toBe("Online");
    expect(subtitle?.getAttribute("data-online")).toBe("true");
    expect(
      container
        .querySelector(".ch-room-header .ch-presence-dot")
        ?.getAttribute("data-online"),
    ).toBe("true");

    const dispatchPointer = (
      el: HTMLElement,
      type: "pointerdown" | "pointermove" | "pointerup",
      init: {
        pointerId: number;
        pointerType: "touch" | "mouse";
        clientX: number;
        clientY: number;
        button?: number;
        buttons?: number;
      },
    ) => {
      const evt = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: init.clientX,
        clientY: init.clientY,
        button: init.button ?? 0,
        buttons: init.buttons ?? 1,
      });
      Object.defineProperty(evt, "pointerId", { value: init.pointerId });
      Object.defineProperty(evt, "pointerType", { value: init.pointerType });
      fireEvent(el, evt);
    };

    // Sliding right past threshold on OWN message (402) triggers reply!
    const ownMsg = container.querySelector(
      '[data-ch-message][data-message-id="402"]',
    ) as HTMLElement;
    dispatchPointer(ownMsg, "pointerdown", {
      pointerId: 1,
      pointerType: "touch",
      clientX: 100,
      clientY: 200,
    });
    dispatchPointer(ownMsg, "pointermove", {
      pointerId: 1,
      pointerType: "touch",
      clientX: 170,
      clientY: 202,
    });
    expect(ownMsg.getAttribute("data-swiping")).toBe("true");
    dispatchPointer(ownMsg, "pointerup", {
      pointerId: 1,
      pointerType: "touch",
      clientX: 170,
      clientY: 202,
    });
    expect(screen.getByPlaceholderText("Reply to You...")).toBeTruthy();

    // Cancel reply, then slide right and drag BACK to start on incoming message (401) -> must NOT reply.
    fireEvent.click(screen.getByRole("button", { name: "Cancel reply" }));
    const otherMsg = container.querySelector(
      '[data-ch-message][data-message-id="401"]',
    ) as HTMLElement;
    dispatchPointer(otherMsg, "pointerdown", {
      pointerId: 2,
      pointerType: "mouse",
      clientX: 100,
      clientY: 200,
      button: 0,
      buttons: 1,
    });
    dispatchPointer(otherMsg, "pointermove", {
      pointerId: 2,
      pointerType: "mouse",
      clientX: 170,
      clientY: 200,
      buttons: 1,
    });
    expect(otherMsg.getAttribute("data-swiping")).toBe("true");
    dispatchPointer(otherMsg, "pointermove", {
      pointerId: 2,
      pointerType: "mouse",
      clientX: 110,
      clientY: 200,
      buttons: 1,
    });
    dispatchPointer(otherMsg, "pointerup", {
      pointerId: 2,
      pointerType: "mouse",
      clientX: 110,
      clientY: 200,
      buttons: 0,
    });
    expect(screen.queryByPlaceholderText(/Reply to/)).toBeNull();

    client.destroy();
  });

  it("reveals touch message actions on bubble tap, opens menu on long-press, and ignores desktop mouse clicks", () => {
    vi.useFakeTimers();
    const client = createChatClient({
      baseUrl: "https://mock.chathouse.local",
      session: { token: "tok" },
      userId: "me",
      options: {
        autoConnect: false,
        autoJoinConversationsInBackground: false,
        tabHiddenDowngradeDelayMs: 0,
      },
      platform: { fetch: async () => new Response("{}", { status: 200 }) },
    });

    getChatClientStore(client).update(
      [CHAT_TOPICS.conversations, CHAT_TOPICS.messages("10")],
      (s) => {
        const conversationsById = {
          "10": {
            channelId: "10",
            channelType: "dm" as const,
            name: null,
            displayTitle: "Taylor Chen",
            isPublic: false,
            metadata: {},
            createdAt: 1_700_000_000_000,
            otherUser: {
              userId: "taylor",
              displayName: "Taylor Chen",
              avatarUrl: null,
              isOnline: true,
              joinedAt: 1_700_000_000_000,
              lastReceivedMessageId: null,
              lastReadMessageId: null,
            },
            lastReceivedMessageId: null,
            lastReadMessageId: null,
            lastMessage: null,
            unreadCount: 0,
            hasUnread: false,
            mutedUntil: null,
          },
        };
        const tl = createEmptyTimeline();
        tl.initialized = true;
        tl.messageIds = ["501", "502"];
        return {
          ...s,
          conversationsById,
          sortedConversationIds:
            sortConversationIdsByActivity(conversationsById),
          inbox: { ...s.inbox, initialized: true },
          timelines: { "10": tl },
          messagesById: {
            "501": {
              id: "501",
              channelId: "10",
              senderId: "taylor",
              content: "How're you doing?",
              createdAt: 1_700_000_001_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
            "502": {
              id: "502",
              channelId: "10",
              senderId: "me",
              content: "Doing great!",
              createdAt: 1_700_000_002_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: "501",
              forwardedFrom: null,
            },
          },
        };
      },
    );

    try {
      const { container } = render(
        <ChatProvider client={client}>
          <ChatApp initialChannelId="10" />
        </ChatProvider>,
      );

      const dispatchPointer = (
        el: Element,
        type: "pointerdown" | "pointermove" | "pointerup",
        init: {
          pointerId: number;
          pointerType: "touch" | "mouse";
          clientX: number;
          clientY: number;
        },
      ) => {
        const evt = new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: init.clientX,
          clientY: init.clientY,
          button: 0,
          buttons: type === "pointerup" ? 0 : 1,
        });
        Object.defineProperty(evt, "pointerId", { value: init.pointerId });
        Object.defineProperty(evt, "pointerType", { value: init.pointerType });
        fireEvent(el, evt);
      };

      const msg1 = container.querySelector(
        '[data-ch-message][data-message-id="501"]',
      ) as HTMLElement;
      const msg2 = container.querySelector(
        '[data-ch-message][data-message-id="502"]',
      ) as HTMLElement;
      const bubble1 = msg1.querySelector(".ch-message-bubble") as HTMLElement;
      const bubble2 = msg2.querySelector(".ch-message-bubble") as HTMLElement;

      // Both messages start clean at rest.
      expect(msg1.getAttribute("data-active")).toBe("false");
      expect(msg2.getAttribute("data-active")).toBe("false");

      // Desktop mouse click does not toggle touch-active state.
      dispatchPointer(bubble1, "pointerdown", {
        pointerId: 1,
        pointerType: "mouse",
        clientX: 40,
        clientY: 40,
      });
      dispatchPointer(bubble1, "pointerup", {
        pointerId: 1,
        pointerType: "mouse",
        clientX: 40,
        clientY: 40,
      });
      expect(msg1.getAttribute("data-active")).toBe("false");

      // Single touch tap reveals actions for msg1.
      dispatchPointer(bubble1, "pointerdown", {
        pointerId: 2,
        pointerType: "touch",
        clientX: 40,
        clientY: 40,
      });
      dispatchPointer(bubble1, "pointerup", {
        pointerId: 2,
        pointerType: "touch",
        clientX: 41,
        clientY: 41,
      });
      expect(msg1.getAttribute("data-active")).toBe("true");
      expect(msg2.getAttribute("data-active")).toBe("false");

      // Touch tap on msg2 switches active state exclusively to msg2.
      dispatchPointer(bubble2, "pointerdown", {
        pointerId: 3,
        pointerType: "touch",
        clientX: 120,
        clientY: 120,
      });
      dispatchPointer(bubble2, "pointerup", {
        pointerId: 3,
        pointerType: "touch",
        clientX: 120,
        clientY: 120,
      });
      expect(msg1.getAttribute("data-active")).toBe("false");
      expect(msg2.getAttribute("data-active")).toBe("true");

      // Tapping an interactive reply quote inside msg2 does not toggle msg2 off via bubble tap.
      const quoteBtn = msg2.querySelector(
        "[data-ch-reply-preview]",
      ) as HTMLElement;
      dispatchPointer(quoteBtn, "pointerdown", {
        pointerId: 4,
        pointerType: "touch",
        clientX: 120,
        clientY: 110,
      });
      dispatchPointer(quoteBtn, "pointerup", {
        pointerId: 4,
        pointerType: "touch",
        clientX: 120,
        clientY: 110,
      });
      expect(msg2.getAttribute("data-active")).toBe("true");

      // Scrolling the message list dismisses touch-active state.
      const list = container.querySelector(".ch-message-list") as HTMLElement;
      fireEvent.scroll(list);
      expect(msg2.getAttribute("data-active")).toBe("false");

      // Tapping msg1 then pressing Escape dismisses it.
      dispatchPointer(bubble1, "pointerdown", {
        pointerId: 5,
        pointerType: "touch",
        clientX: 40,
        clientY: 40,
      });
      dispatchPointer(bubble1, "pointerup", {
        pointerId: 5,
        pointerType: "touch",
        clientX: 40,
        clientY: 40,
      });
      expect(msg1.getAttribute("data-active")).toBe("true");
      fireEvent.keyDown(document, { key: "Escape" });
      expect(msg1.getAttribute("data-active")).toBe("false");

      // Moving finger beyond slop cancels long-press so menu does NOT open.
      dispatchPointer(bubble1, "pointerdown", {
        pointerId: 6,
        pointerType: "touch",
        clientX: 40,
        clientY: 40,
      });
      dispatchPointer(bubble1, "pointermove", {
        pointerId: 6,
        pointerType: "touch",
        clientX: 40,
        clientY: 60,
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(msg1.getAttribute("data-actions-open")).toBe("false");
      expect(document.querySelector("[data-ch-actions-menu]")).toBeNull();
      dispatchPointer(bubble1, "pointerup", {
        pointerId: 6,
        pointerType: "touch",
        clientX: 40,
        clientY: 60,
      });

      // Stationary touch long-press opens the actions dropdown menu directly and suppresses native contextmenu.
      dispatchPointer(bubble1, "pointerdown", {
        pointerId: 7,
        pointerType: "touch",
        clientX: 40,
        clientY: 40,
      });
      act(() => {
        vi.advanceTimersByTime(430);
      });
      expect(msg1.getAttribute("data-actions-open")).toBe("true");
      expect(msg1.getAttribute("data-active")).toBe("true");
      expect(document.querySelector("[data-ch-actions-menu]")).not.toBeNull();

      const ctxEvt = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
      });
      bubble1.dispatchEvent(ctxEvt);
      expect(ctxEvt.defaultPrevented).toBe(true);

      // Lifting finger keeps the opened menu intact.
      dispatchPointer(bubble1, "pointerup", {
        pointerId: 7,
        pointerType: "touch",
        clientX: 40,
        clientY: 40,
      });
      expect(msg1.getAttribute("data-actions-open")).toBe("true");
      expect(document.querySelector("[data-ch-actions-menu]")).not.toBeNull();
    } finally {
      vi.useRealTimers();
      client.destroy();
    }
  });

  it("declares touch tool-hiding rules after .ch-icon-btn and scopes hover reveal to fine pointers in styles.css", () => {
    const css = readFileSync(resolve(__dirname, "styles.css"), "utf8");
    const iconBtnIdx = css.indexOf(".ch-icon-btn {");
    const touchQueryIdx = css.indexOf("@media (hover: none), (pointer: coarse)");
    const desktopHideIdx = css.indexOf(
      ".ch-message-tools .ch-message-tool-desktop",
    );
    const fineHoverIdx = css.indexOf(
      "@media (hover: hover) and (pointer: fine)",
    );

    expect(iconBtnIdx).toBeGreaterThan(-1);
    expect(touchQueryIdx).toBeGreaterThan(iconBtnIdx);
    expect(desktopHideIdx).toBeGreaterThan(touchQueryIdx);
    expect(fineHoverIdx).toBeGreaterThan(-1);
    expect(css).not.toMatch(
      /^\.ch-message:hover \.ch-message-tools/m,
    );
  });

  it("hides sender names in 1-on-1 DMs, keeps them in groups, and collapses repeated avatars per burst", () => {
    const client = createChatClient({
      baseUrl: "https://mock.chathouse.local",
      session: { token: "tok" },
      userId: "me",
      options: {
        autoConnect: false,
        autoJoinConversationsInBackground: false,
        tabHiddenDowngradeDelayMs: 0,
      },
      platform: { fetch: async () => new Response("{}", { status: 200 }) },
    });

    const baseTs = 1_700_000_000_000;
    getChatClientStore(client).update(
      [
        CHAT_TOPICS.conversations,
        CHAT_TOPICS.messages("101"),
        CHAT_TOPICS.messages("102"),
      ],
      (s) => {
        const conversationsById = {
          "101": {
            channelId: "101",
            channelType: "dm" as const,
            name: null,
            displayTitle: "Taylor Chen",
            isPublic: false,
            metadata: {},
            createdAt: baseTs,
            otherUser: {
              userId: "taylor",
              displayName: "Taylor Chen",
              avatarUrl: null,
              isOnline: true,
              joinedAt: baseTs,
              lastReceivedMessageId: null,
              lastReadMessageId: null,
            },
            lastReceivedMessageId: null,
            lastReadMessageId: null,
            lastMessage: null,
            unreadCount: 0,
            hasUnread: false,
            mutedUntil: null,
          },
          "102": {
            channelId: "102",
            channelType: "group" as const,
            name: "Design",
            displayTitle: "Design",
            isPublic: false,
            metadata: {},
            createdAt: baseTs,
            otherUser: null,
            lastReceivedMessageId: null,
            lastReadMessageId: null,
            lastMessage: null,
            unreadCount: 0,
            hasUnread: false,
            mutedUntil: null,
          },
        };

        const dmTl = createEmptyTimeline();
        dmTl.initialized = true;
        dmTl.messageIds = ["601", "602", "603", "604", "605", "606"];

        const grpTl = createEmptyTimeline();
        grpTl.initialized = true;
        grpTl.messageIds = ["701", "702", "703"];

        return {
          ...s,
          usersById: {
            taylor: {
              userId: "taylor",
              displayName: "Taylor Chen",
              avatarUrl: null,
            },
            alice: { userId: "alice", displayName: "Alice", avatarUrl: null },
            bob: { userId: "bob", displayName: "Bob", avatarUrl: null },
          },
          conversationsById,
          sortedConversationIds:
            sortConversationIdsByActivity(conversationsById),
          inbox: { ...s.inbox, initialized: true },
          timelines: { "101": dmTl, "102": grpTl },
          messagesById: {
            "601": {
              id: "601",
              channelId: "101",
              senderId: "taylor",
              content: "Burst 1",
              createdAt: baseTs + 1_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
            "602": {
              id: "602",
              channelId: "101",
              senderId: "taylor",
              content: "Burst 2",
              createdAt: baseTs + 20_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
            "603": {
              id: "603",
              channelId: "101",
              senderId: "taylor",
              content: "Burst 3",
              createdAt: baseTs + 40_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
            "604": {
              id: "604",
              channelId: "101",
              senderId: "taylor",
              content: "Much later",
              createdAt: baseTs + 40_000 + 6 * 60_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
            "605": {
              id: "605",
              channelId: "101",
              senderId: "me",
              content: "Own 1",
              createdAt: baseTs + 40_000 + 6 * 60_000 + 1_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
            "606": {
              id: "606",
              channelId: "101",
              senderId: "me",
              content: "Own 2",
              createdAt: baseTs + 40_000 + 6 * 60_000 + 5_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
            "701": {
              id: "701",
              channelId: "102",
              senderId: "alice",
              content: "Group burst 1",
              createdAt: baseTs + 1_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
            "702": {
              id: "702",
              channelId: "102",
              senderId: "alice",
              content: "Group burst 2",
              createdAt: baseTs + 15_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
            "703": {
              id: "703",
              channelId: "102",
              senderId: "bob",
              content: "Hey folks",
              createdAt: baseTs + 20_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
          },
        };
      },
    );

    const { container, rerender } = render(
      <ChatProvider client={client}>
        <ChatApp channelId="101" />
      </ChatProvider>,
    );

    // 1-on-1 DM: zero sender name labels rendered above bubbles.
    expect(container.querySelectorAll(".ch-message-sender").length).toBe(0);

    const dmMsg = (id: string) =>
      container.querySelector(
        `[data-ch-message][data-message-id="${id}"]`,
      ) as HTMLElement;

    // 3-message incoming burst: avatar only on last message; spacer on first & middle.
    expect(dmMsg("601").getAttribute("data-group-position")).toBe("first");
    expect(dmMsg("601").getAttribute("data-grouped-prev")).toBe("false");
    expect(dmMsg("601").querySelector(".ch-message-avatar")).toBeNull();
    expect(dmMsg("601").querySelector(".ch-message-avatar-spacer")).not.toBeNull();

    expect(dmMsg("602").getAttribute("data-group-position")).toBe("middle");
    expect(dmMsg("602").getAttribute("data-grouped-prev")).toBe("true");
    expect(dmMsg("602").querySelector(".ch-message-avatar")).toBeNull();
    expect(dmMsg("602").querySelector(".ch-message-avatar-spacer")).not.toBeNull();

    expect(dmMsg("603").getAttribute("data-group-position")).toBe("last");
    expect(dmMsg("603").getAttribute("data-grouped-prev")).toBe("true");
    expect(dmMsg("603").querySelector(".ch-message-avatar")).not.toBeNull();
    expect(dmMsg("603").querySelector(".ch-message-avatar-spacer")).toBeNull();

    // >5 minute gap starts a fresh standalone burst with its own avatar.
    expect(dmMsg("604").getAttribute("data-group-position")).toBe("single");
    expect(dmMsg("604").getAttribute("data-grouped-prev")).toBe("false");
    expect(dmMsg("604").querySelector(".ch-message-avatar")).not.toBeNull();

    // Outgoing burst groups cleanly without avatars or spacers.
    expect(dmMsg("605").getAttribute("data-group-position")).toBe("first");
    expect(dmMsg("606").getAttribute("data-group-position")).toBe("last");
    expect(dmMsg("606").getAttribute("data-grouped-prev")).toBe("true");
    expect(dmMsg("606").querySelector(".ch-message-avatar")).toBeNull();
    expect(dmMsg("606").querySelector(".ch-message-avatar-spacer")).toBeNull();

    // Group channel: sender name appears once at start of burst, avatar once at end of burst.
    rerender(
      <ChatProvider client={client}>
        <ChatApp channelId="102" />
      </ChatProvider>,
    );

    const grpMsg = (id: string) =>
      container.querySelector(
        `[data-ch-message][data-message-id="${id}"]`,
      ) as HTMLElement;

    expect(grpMsg("701").querySelector(".ch-message-sender")?.textContent).toBe(
      "Alice",
    );
    expect(grpMsg("701").querySelector(".ch-message-avatar")).toBeNull();
    expect(grpMsg("701").querySelector(".ch-message-avatar-spacer")).not.toBeNull();

    expect(grpMsg("702").querySelector(".ch-message-sender")).toBeNull();
    expect(grpMsg("702").querySelector(".ch-message-avatar")).not.toBeNull();
    expect(grpMsg("702").querySelector(".ch-message-avatar-spacer")).toBeNull();

    expect(grpMsg("703").getAttribute("data-group-position")).toBe("single");
    expect(grpMsg("703").querySelector(".ch-message-sender")?.textContent).toBe(
      "Bob",
    );
    expect(grpMsg("703").querySelector(".ch-message-avatar")).not.toBeNull();

    client.destroy();
  });

  it("marks the target channel's unread message read on channel switch and on focus after background open", () => {
    const client = createChatClient({
      baseUrl: "https://mock.chathouse.local",
      session: { token: "tok" },
      userId: "me",
      options: {
        autoConnect: false,
        autoJoinConversationsInBackground: false,
        tabHiddenDowngradeDelayMs: 0,
      },
      platform: { fetch: async () => new Response("{}", { status: 200 }) },
    });

    const makeConv = (
      channelId: string,
      peerId: string,
      lastMsgId: string,
      lastReadId: string | null,
      unreadCount: number,
    ) => ({
      channelId,
      channelType: "dm" as const,
      name: null,
      displayTitle: peerId,
      isPublic: false,
      metadata: {},
      createdAt: 1_700_000_000_000,
      otherUser: {
        userId: peerId,
        displayName: peerId,
        avatarUrl: null,
        isOnline: true,
        joinedAt: 1_700_000_000_000,
        lastReceivedMessageId: null,
        lastReadMessageId: null,
      },
      lastReceivedMessageId: null,
      lastReadMessageId: lastReadId,
      lastMessage: {
        messageId: lastMsgId,
        senderId: peerId,
        sender: null,
        previewText: "hi",
        isDeleted: false,
        attachmentCount: 0,
        createdAt: 1_700_000_001_000,
      },
      unreadCount,
      hasUnread: unreadCount > 0,
      mutedUntil: null,
    });

    const tlA = createEmptyTimeline();
    tlA.messageIds = ["900"];
    const tlB = createEmptyTimeline();
    tlB.initialized = true;
    tlB.messageIds = ["800"];
    const tlC = createEmptyTimeline();
    tlC.messageIds = ["950"];

    getChatClientStore(client).update(
      [
        CHAT_TOPICS.connection,
        CHAT_TOPICS.conversations,
        CHAT_TOPICS.messages("10"),
        CHAT_TOPICS.messages("20"),
        CHAT_TOPICS.messages("30"),
      ],
      (s) => {
        const conversationsById = {
          "10": makeConv("10", "alice", "900", "700", 1),
          "20": makeConv("20", "bob", "800", "800", 0),
          "30": makeConv("30", "carol", "950", "700", 1),
        };
        return {
          ...s,
          connection: { status: "connected", latencyMs: 12, error: null },
          conversationsById,
          sortedConversationIds:
            sortConversationIdsByActivity(conversationsById),
          inbox: { ...s.inbox, initialized: true },
          timelines: { "10": tlA, "20": tlB, "30": tlC },
          messagesById: {
            "800": {
              id: "800",
              channelId: "20",
              senderId: "bob",
              content: "Already read",
              createdAt: 1_700_000_001_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
            "900": {
              id: "900",
              channelId: "10",
              senderId: "alice",
              content: "New unread in A",
              createdAt: 1_700_000_002_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
            "950": {
              id: "950",
              channelId: "30",
              senderId: "carol",
              content: "Background notification msg",
              createdAt: 1_700_000_003_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
          },
        };
      },
    );

    const markReadSpy = vi
      .spyOn(client, "markChannelRead")
      .mockResolvedValue(undefined);
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);

    try {
      const { rerender } = render(
        <ChatProvider client={client}>
          <ChatApp channelId="20" />
        </ChatProvider>,
      );
      expect(markReadSpy).not.toHaveBeenCalled();

      // Scenario 1: focused switch from Chat B ("20", msg "800") -> Chat A ("10", unread msg "900").
      // Must mark ("10", "900"), never stale ("10", "800") and never wiped to null.
      rerender(
        <ChatProvider client={client}>
          <ChatApp channelId="10" />
        </ChatProvider>,
      );
      expect(markReadSpy).toHaveBeenCalledTimes(1);
      expect(markReadSpy).toHaveBeenCalledWith("10", "900");

      markReadSpy.mockClear();

      // Scenario 2: background notification click opens Chat C ("30", unread msg "950") while unfocused,
      // then OS finishes focusing the window.
      hasFocusSpy.mockReturnValue(false);
      rerender(
        <ChatProvider client={client}>
          <ChatApp channelId="30" />
        </ChatProvider>,
      );
      expect(markReadSpy).not.toHaveBeenCalled();

      hasFocusSpy.mockReturnValue(true);
      fireEvent(window, new Event("focus"));
      expect(markReadSpy).toHaveBeenCalledTimes(1);
      expect(markReadSpy).toHaveBeenCalledWith("30", "950");
    } finally {
      hasFocusSpy.mockRestore();
      markReadSpy.mockRestore();
      client.destroy();
    }
  });

  it("folds long chat messages with Read more / Show less while keeping short messages unfolded", () => {
    const client = createChatClient({
      baseUrl: "https://mock.chathouse.local",
      session: { token: "tok" },
      userId: "me",
      options: {
        autoConnect: false,
        autoJoinConversationsInBackground: false,
        tabHiddenDowngradeDelayMs: 0,
      },
      platform: { fetch: async () => new Response("{}", { status: 200 }) },
    });

    const longBody = "Long message text ".repeat(45).trim();
    getChatClientStore(client).update(
      [CHAT_TOPICS.conversations, CHAT_TOPICS.messages("10")],
      (s) => {
        const conversationsById = {
          "10": {
            channelId: "10",
            channelType: "group" as const,
            name: "General",
            displayTitle: "General",
            isPublic: true,
            metadata: {},
            createdAt: 1_700_000_000_000,
            otherUser: null,
            lastReceivedMessageId: null,
            lastReadMessageId: null,
            lastMessage: null,
            unreadCount: 0,
            hasUnread: false,
            mutedUntil: null,
          },
        };
        const tl = createEmptyTimeline();
        tl.initialized = true;
        tl.messageIds = ["1", "2"];
        return {
          ...s,
          conversationsById,
          sortedConversationIds:
            sortConversationIdsByActivity(conversationsById),
          inbox: { ...s.inbox, initialized: true },
          timelines: { "10": tl },
          messagesById: {
            "1": {
              id: "1",
              channelId: "10",
              senderId: "alice",
              content: "Short hello",
              createdAt: 1_700_000_001_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
            "2": {
              id: "2",
              channelId: "10",
              senderId: "alice",
              content: longBody,
              createdAt: 1_700_000_002_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
          },
        };
      },
    );

    try {
      const { container } = render(
        <ChatProvider client={client}>
          <ChatApp initialChannelId="10" />
        </ChatProvider>,
      );

      // Only the long message shows Read more
      const toggleButtons = screen.getAllByRole("button", {
        name: "Read more",
      });
      expect(toggleButtons).toHaveLength(1);
      const toggle = toggleButtons[0]!;
      expect(toggle.getAttribute("aria-expanded")).toBe("false");

      const collapsedBodies = container.querySelectorAll(
        '[data-ch-collapsible-body][data-collapsed="true"]',
      );
      expect(collapsedBodies).toHaveLength(1);

      fireEvent.click(toggle);
      expect(
        screen.getByRole("button", { name: "Show less" }).getAttribute(
          "aria-expanded",
        ),
      ).toBe("true");
      expect(
        container.querySelectorAll(
          '[data-ch-collapsible-body][data-collapsed="true"]',
        ),
      ).toHaveLength(0);

      fireEvent.click(screen.getByRole("button", { name: "Show less" }));
      expect(
        screen.getByRole("button", { name: "Read more" }).getAttribute(
          "aria-expanded",
        ),
      ).toBe("false");
    } finally {
      client.destroy();
    }
  });

  it("folds long thread comments and supports opt-in safe Markdown and custom renderers", () => {
    const client = createThreadsClient({
      baseUrl: "https://mock-threads.chathouse.local",
      session: { token: "tok" },
      userId: "me",
      options: { autoBootstrap: false, autoHydrateVotes: false },
      platform: { fetch: async () => new Response("{}", { status: 200 }) },
    });

    const richBody = [
      "Check **bold**, *italic*, ~~strike~~, `inline_code`, and user_id_foo with 2 * 3 * 4.",
      "Visit [Docs](https://chathouse.dev/docs) or https://example.com/a_(b).",
      "Unsafe: [xss](javascript:alert(1)) and ![pixel](https://evil.example/p.png) and <script>alert(1)</script>",
      "> Quoted line",
      "- First item",
      "- Second item",
      "```ts",
      "const x = 1;",
      "```",
    ].join("\n");

    const longCommentBody = Array.from(
      { length: 16 },
      (_, idx) => `Paragraph line ${idx + 1}`,
    ).join("\n");

    const bKey = makeBranchKey("post-md", null, "hot");
    getThreadsClientStore(client).update(
      [THREADS_TOPICS.thread("post-md"), THREADS_TOPICS.branch(bKey)],
      (s) => {
        const branch = createEmptyBranch("post-md", null, "hot");
        branch.commentIds = ["c1", "c2"];
        branch.total = 2;
        branch.initialized = true;
        return {
          ...s,
          threadsById: {
            "post-md": {
              id: "post-md",
              title: "Formatting Test",
              subtitle: null,
              body: null,
              isLocked: false,
              isArchived: false,
              maxDepth: 6,
              commentCount: 2,
              attachments: [],
              metadata: {},
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z",
            },
          },
          commentsById: {
            c1: {
              id: "c1",
              threadId: "post-md",
              parentId: null,
              depth: 0,
              authorId: "alice",
              body: richBody,
              attachments: [],
              upvotes: 1,
              downvotes: 0,
              replyCount: 0,
              isPinned: false,
              isEdited: false,
              isDeleted: false,
              metadata: {},
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z",
            },
            c2: {
              id: "c2",
              threadId: "post-md",
              parentId: null,
              depth: 0,
              authorId: "bob",
              body: longCommentBody,
              attachments: [],
              upvotes: 0,
              downvotes: 0,
              replyCount: 0,
              isPinned: false,
              isEdited: false,
              isDeleted: false,
              metadata: {},
              createdAt: "2026-01-01T00:00:01Z",
              updatedAt: "2026-01-01T00:00:01Z",
            },
          },
          branchesByKey: { [bKey]: branch },
        };
      },
    );

    try {
      // 1. Default (`enableMarkdown` omitted / false): plain text, no Markdown elements
      const { container, rerender } = render(
        <ThreadsProvider client={client}>
          <ThreadView threadId="post-md" />
        </ThreadsProvider>,
      );

      expect(container.querySelector("[data-ch-markdown]")).toBeNull();
      expect(container.querySelector("strong")).toBeNull();
      expect(container.querySelector("a")).toBeNull();
      // Long comment (`c2`, 16 lines) is folded by default
      const readMore = screen.getByRole("button", { name: "Read more" });
      expect(readMore).toBeTruthy();
      fireEvent.click(readMore);
      expect(screen.getByRole("button", { name: "Show less" })).toBeTruthy();

      // 2. Opt-in `enableMarkdown={true}`: safe subset rendered, XSS & images blocked
      rerender(
        <ThreadsProvider client={client}>
          <ThreadView threadId="post-md" enableMarkdown />
        </ThreadsProvider>,
      );

      expect(container.querySelector("strong")?.textContent).toBe("bold");
      expect(container.querySelector("em")?.textContent).toBe("italic");
      expect(container.querySelector("del")?.textContent).toBe("strike");
      expect(container.querySelector("[data-ch-md-code]")?.textContent).toBe(
        "inline_code",
      );
      expect(
        container.querySelector("[data-ch-md-pre] code")?.textContent,
      ).toBe("const x = 1;");
      expect(container.querySelector("blockquote")?.textContent).toBe(
        "Quoted line",
      );
      expect(
        Array.from(container.querySelectorAll("ul li")).map(
          (n) => n.textContent,
        ),
      ).toEqual(["First item", "Second item"]);

      // snake_case & math remain plain text (only one <em> from `*italic*`)
      expect(container.querySelectorAll("em")).toHaveLength(1);
      expect(container.textContent).toContain("user_id_foo");
      expect(container.textContent).toContain("2 * 3 * 4");

      // Safe links only; javascript: rejected; raw <script> and external <img> never created
      const links = Array.from(container.querySelectorAll("a"));
      expect(links.map((a) => a.getAttribute("href"))).toEqual([
        "https://chathouse.dev/docs",
        "https://example.com/a_(b)",
        "https://evil.example/p.png",
      ]);
      for (const a of links) {
        expect(a.getAttribute("target")).toBe("_blank");
        expect(a.getAttribute("rel")).toBe("noopener noreferrer nofollow");
      }
      expect(container.querySelector("script")).toBeNull();
      expect(container.querySelector("img")).toBeNull();
      expect(container.textContent).toContain("<script>alert(1)</script>");
      expect(container.textContent).toContain("[xss](javascript:alert(1))");

      // 3. Custom `renderCommentBody` overrides built-in plain/Markdown rendering
      rerender(
        <ThreadsProvider client={client}>
          <ThreadView
            threadId="post-md"
            enableMarkdown
            renderCommentBody={(c) => (
              <span data-testid={`custom-${c.id}`}>Custom: {c.id}</span>
            )}
          />
        </ThreadsProvider>,
      );
      expect(screen.getByTestId("custom-c1").textContent).toBe("Custom: c1");
      expect(container.querySelector("[data-ch-markdown]")).toBeNull();
    } finally {
      client.destroy();
    }
  });

  it("supports opt-in enableMarkdown and renderMessageContent on ChatApp", () => {
    const client = createChatClient({
      baseUrl: "https://mock.chathouse.local",
      session: { token: "tok" },
      userId: "me",
      options: {
        autoConnect: false,
        autoJoinConversationsInBackground: false,
        tabHiddenDowngradeDelayMs: 0,
      },
      platform: { fetch: async () => new Response("{}", { status: 200 }) },
    });

    getChatClientStore(client).update(
      [CHAT_TOPICS.conversations, CHAT_TOPICS.messages("10")],
      (s) => {
        const conversationsById = {
          "10": {
            channelId: "10",
            channelType: "group" as const,
            name: "General",
            displayTitle: "General",
            isPublic: true,
            metadata: {},
            createdAt: 1_700_000_000_000,
            otherUser: null,
            lastReceivedMessageId: null,
            lastReadMessageId: null,
            lastMessage: null,
            unreadCount: 0,
            hasUnread: false,
            mutedUntil: null,
          },
        };
        const tl = createEmptyTimeline();
        tl.initialized = true;
        tl.messageIds = ["101"];
        return {
          ...s,
          conversationsById,
          sortedConversationIds:
            sortConversationIdsByActivity(conversationsById),
          inbox: { ...s.inbox, initialized: true },
          timelines: { "10": tl },
          messagesById: {
            "101": {
              id: "101",
              channelId: "10",
              senderId: "me",
              content: "Ship **fast** with `ChatHouse`",
              createdAt: 1_700_000_001_000,
              editedAt: null,
              deletedAt: null,
              attachments: [],
              metadata: {},
              replyToId: null,
              forwardedFrom: null,
            },
          },
        };
      },
    );

    try {
      const { container, rerender } = render(
        <ChatProvider client={client}>
          <ChatApp initialChannelId="10" />
        </ChatProvider>,
      );

      // Plain text by default
      expect(container.querySelector("strong")).toBeNull();
      expect(screen.getByText("Ship **fast** with `ChatHouse`")).toBeTruthy();

      // Opt-in Markdown
      rerender(
        <ChatProvider client={client}>
          <ChatApp initialChannelId="10" enableMarkdown />
        </ChatProvider>,
      );
      expect(container.querySelector("strong")?.textContent).toBe("fast");
      expect(container.querySelector("[data-ch-md-code]")?.textContent).toBe(
        "ChatHouse",
      );

      // Custom renderer override
      rerender(
        <ChatProvider client={client}>
          <ChatApp
            initialChannelId="10"
            enableMarkdown
            renderMessageContent={(msg) => (
              <span data-testid="custom-msg">{msg.content.toUpperCase()}</span>
            )}
          />
        </ChatProvider>,
      );
      expect(screen.getByTestId("custom-msg").textContent).toBe(
        "SHIP **FAST** WITH `CHATHOUSE`",
      );
    } finally {
      client.destroy();
    }
  });
});
