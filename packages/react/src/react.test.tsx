import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  ChatProvider,
  formatVoiceDuration,
  useChatClient,
  useChatStatus,
  useComments,
  useConversations,
  useMessages,
  useVoiceRecorder,
  useVote,
} from "./index";
import {
  downsampleWaveform,
  normalizeVoiceMimeType,
  selectSupportedVoiceMimeType,
} from "@chathouse/chat-react";
import { MockChatProvider, MockThreadsProvider } from "./testing";

afterEach(cleanup);

function ChatProbe() {
  const { status, isConnected } = useChatStatus();
  const { conversations } = useConversations({ autoLoad: false });
  const { messages } = useMessages("100", {
    autoLoad: false,
    subscribe: "manual",
  });
  return (
    <div>
      <span data-testid="status">{isConnected ? status : "off"}</span>
      <span data-testid="conv-count">{conversations.length}</span>
      <span data-testid="first-msg">{messages[0]?.content ?? ""}</span>
    </div>
  );
}

function ThreadsProbe() {
  const { comments } = useComments("post-42", { autoLoad: false });
  const { score, myVote } = useVote("post-42", "c1");
  return (
    <div>
      <span data-testid="comment-body">{comments[0]?.body ?? ""}</span>
      <span data-testid="vote-score">{score}</span>
      <span data-testid="my-vote">{myVote}</span>
    </div>
  );
}

describe("@chathouse/react providers & hooks", () => {
  it("renders seeded Chat state via MockChatProvider", () => {
    render(
      <MockChatProvider
        seed={{
          conversations: [
            {
              channelId: "100",
              channelType: "group",
              name: "Engineering",
              displayTitle: "Engineering",
              isPublic: false,
              metadata: {},
              createdAt: 1_700_000_000_000,
              otherUser: null,
              lastReceivedMessageId: null,
              lastReadMessageId: null,
              lastMessage: null,
              unreadCount: 2,
              hasUnread: true,
              mutedUntil: null,
            },
          ],
          messagesByChannel: {
            "100": [
              {
                id: "5001",
                channelId: "100",
                senderId: "alice",
                content: "Welcome to ChatHouse!",
                createdAt: 1_700_000_000_100,
                editedAt: null,
                deletedAt: null,
                attachments: [],
                metadata: {},
                replyToId: null,
                forwardedFrom: null,
              },
            ],
          },
        }}
      >
        <ChatProbe />
      </MockChatProvider>,
    );

    expect(screen.getByTestId("status").textContent).toBe("connected");
    expect(screen.getByTestId("conv-count").textContent).toBe("1");
    expect(screen.getByTestId("first-msg").textContent).toBe(
      "Welcome to ChatHouse!",
    );
  });

  it("renders seeded Threads state via MockThreadsProvider", () => {
    render(
      <MockThreadsProvider
        seed={{
          comments: [
            {
              id: "c1",
              threadId: "post-42",
              parentId: null,
              depth: 0,
              authorId: "bob",
              body: "Great writeup!",
              attachments: [],
              upvotes: 12,
              downvotes: 3,
              replyCount: 0,
              isPinned: false,
              isEdited: false,
              isDeleted: false,
              metadata: {},
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z",
            },
          ],
          myVotes: { c1: 1 },
        }}
      >
        <ThreadsProbe />
      </MockThreadsProvider>,
    );

    expect(screen.getByTestId("comment-body").textContent).toBe(
      "Great writeup!",
    );
    expect(screen.getByTestId("vote-score").textContent).toBe("9");
    expect(screen.getByTestId("my-vote").textContent).toBe("1");
  });

  it("isolates owned ChatProvider client cleanly when userId changes (SPA account switch)", () => {
    const observedClients: unknown[] = [];
    function Inspector() {
      const client = useChatClient();
      observedClients.push(client);
      return (
        <span data-testid="uid">{client.inspect().currentUserId ?? ""}</span>
      );
    }

    const { rerender } = render(
      <ChatProvider
        baseUrl="https://mock.chathouse.local"
        userId="alice"
        session={{ token: "tok_a", sessionKey: "alice" }}
        options={{ autoConnect: false }}
      >
        <Inspector />
      </ChatProvider>,
    );
    expect(screen.getByTestId("uid").textContent).toBe("alice");

    rerender(
      <ChatProvider
        baseUrl="https://mock.chathouse.local"
        userId="bob"
        session={{ token: "tok_b", sessionKey: "bob" }}
        options={{ autoConnect: false }}
      >
        <Inspector />
      </ChatProvider>,
    );
    expect(screen.getByTestId("uid").textContent).toBe("bob");
    expect(observedClients[0]).not.toBe(
      observedClients[observedClients.length - 1],
    );
  });

  it("gates useVoiceRecorder by client prop and server attachmentTypeAllowlist and normalizes waveforms", () => {
    expect(normalizeVoiceMimeType("audio/ogg;codecs=opus")).toEqual({
      contentType: "audio/ogg",
      extension: "ogg",
    });
    expect(formatVoiceDuration(83_400)).toBe("1:23");

    const bars = downsampleWaveform([0.1, 0.5, 0.9, 0.2, 0.4], 16);
    expect(bars).toHaveLength(16);
    expect(bars.every((b) => Number.isInteger(b) && b >= 8 && b <= 100)).toBe(
      true,
    );

    // Mock MediaRecorder + mediaDevices in jsdom
    const origMR = globalThis.MediaRecorder;
    const origDevices = navigator.mediaDevices;
    (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder =
      class {
        static isTypeSupported = (m: string) => m === "audio/webm;codecs=opus";
      };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [] }) },
    });

    function VoiceProbe({ enabled = true }: { enabled?: boolean }) {
      const rec = useVoiceRecorder({ enabled });
      return <span data-testid="can-record">{String(rec.canRecord)}</span>;
    }

    try {
      // 1. Allowed by default when server config permits audio/*
      const { unmount } = render(
        <MockChatProvider
          seed={{ config: { attachmentTypeAllowlist: ["*/*"] } }}
        >
          <VoiceProbe />
        </MockChatProvider>,
      );
      expect(screen.getByTestId("can-record").textContent).toBe("true");
      unmount();

      // 2. Automatically disabled when server allowlist excludes audio/*
      const { unmount: unmount2 } = render(
        <MockChatProvider
          seed={{
            config: { attachmentTypeAllowlist: ["image/*", "application/pdf"] },
          }}
        >
          <VoiceProbe />
        </MockChatProvider>,
      );
      expect(screen.getByTestId("can-record").textContent).toBe("false");
      unmount2();

      // 3. Respects explicit client-side enabled={false} override
      const { unmount: unmount3 } = render(
        <MockChatProvider
          seed={{ config: { attachmentTypeAllowlist: ["*/*"] } }}
        >
          <VoiceProbe enabled={false} />
        </MockChatProvider>,
      );
      expect(screen.getByTestId("can-record").textContent).toBe("false");
      unmount3();

      // 4. Firefox-style browser supporting both ogg & webm falls back to webm when server only allows audio/webm
      (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder =
        class {
          static isTypeSupported = (m: string) =>
            m === "audio/ogg;codecs=opus" || m === "audio/webm;codecs=opus";
        };
      expect(
        selectSupportedVoiceMimeType(
          (m) =>
            m === "audio/ogg;codecs=opus" || m === "audio/webm;codecs=opus",
          ["audio/webm"],
        ),
      ).toBe("audio/webm;codecs=opus");

      render(
        <MockChatProvider
          seed={{ config: { attachmentTypeAllowlist: ["audio/webm"] } }}
        >
          <VoiceProbe />
        </MockChatProvider>,
      );
      expect(screen.getByTestId("can-record").textContent).toBe("true");
    } finally {
      (globalThis as unknown as { MediaRecorder: unknown }).MediaRecorder =
        origMR;
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: origDevices,
      });
    }
  });
});
