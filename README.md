# ChatHouse React & TypeScript SDK

Add real-time messaging (**Cloud Chat**) and threaded discussions (**Cloud Threads**) to React, React Native, or any TypeScript app in minutes.

## Install

```bash
# Drop-in UI + React hooks (React Web)
pnpm add @chathouse/react @chathouse/react-ui

# Headless hooks only (React Web & React Native)
pnpm add @chathouse/react
```

---

## Quickstart

### Drop-in Components

Render a complete chat inbox, room, or discussion thread in a few lines. Components follow the user's system light/dark theme automatically and expose `--ch-*` CSS variables for easy brand theming.

```tsx
import "@chathouse/react-ui/styles.css";
import { ChatHouseProvider } from "@chathouse/react";
import { ChatApp, ThreadView } from "@chathouse/react-ui";

export function App() {
  return (
    <ChatHouseProvider
      chat={{
        baseUrl: "https://chat.your-app.com",
        session: {
          getSession: () =>
            fetch("/api/chathouse/chat-session").then((r) => r.json()),
        },
      }}
      threads={{
        baseUrl: "https://threads.your-app.com",
        session: {
          getSession: () =>
            fetch("/api/chathouse/threads-session").then((r) => r.json()),
        },
      }}
    >
      <ChatApp />
      <ThreadView threadId="post-42" autoCreate={{ title: "Discussion" }} />
    </ChatHouseProvider>
  );
}
```

---

### Custom Styling with Unstyled Primitives

Need full control over layout and Tailwind or custom CSS? Compose unstyled, accessible primitives from `@chathouse/react-ui/primitives` with built-in scroll anchoring, auto-read tracking, file paste/drag-and-drop, and `data-*` state attributes.

```tsx
import { Chat } from "@chathouse/react-ui/primitives";

export function CustomRoom({ channelId }: { channelId: string }) {
  return (
    <Chat.Room channelId={channelId} className="flex flex-col h-full">
      <Chat.ConnectionBanner />
      <Chat.MessageList className="flex-1 overflow-y-auto p-4 space-y-2">
        {({ messages }) => (
          <>
            {messages.map((m) => (
              <Chat.Message
                key={m.id}
                message={m}
                className="data-[mine=true]:ml-auto"
              >
                <Chat.MessageReplyPreview />
                <p>{m.content}</p>
                <Chat.MessageAttachments />
                <Chat.ReactionPicker />
                <Chat.MessageActions />
              </Chat.Message>
            ))}
            <Chat.ReadObserver />
          </>
        )}
      </Chat.MessageList>
      <Chat.TypingIndicator />
      <Chat.Composer />
    </Chat.Room>
  );
}
```

---

### Headless Hooks (React Web & React Native)

Use hooks directly when building fully custom interfaces or native mobile screens.

```tsx
import {
  useChannel,
  useMessages,
  useMessageActions,
  useTyping,
} from "@chathouse/react/chat";

export function CustomChatScreen({ channelId }: { channelId: string }) {
  const { channel } = useChannel(channelId);
  const { messages, hasOlder, loadOlder } = useMessages(channelId);
  const { send } = useMessageActions(channelId);
  const { typingText, notifyTyping } = useTyping(channelId);

  // Render with React DOM or React Native components
}
```

```tsx
import { useThread, useComments, useVote } from "@chathouse/react/threads";

export function CustomThread({ threadId }: { threadId: string }) {
  const { thread } = useThread(threadId, { autoCreate: { title: "Comments" } });
  const { comments, postComment, loadMore, hasMore } = useComments(threadId);
  // Render comments and wire up useVote(threadId, comment.id)
}
```

---

## Packages

| Package                   | What it provides                                                                                                                     | Environments                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| `@chathouse/react`        | `<ChatHouseProvider>`, hooks for Cloud Chat (`/chat`) and Cloud Threads (`/threads`), and offline test providers (`/testing`)        | React Web & React Native             |
| `@chathouse/react-ui`     | Drop-in styled components (`<ChatApp />`, `<ChatInbox />`, `<ChatRoom />`, `<ThreadView />`) and unstyled primitives (`/primitives`) | React Web                            |
| `@chathouse/chat-core`    | Framework-agnostic Cloud Chat TypeScript client                                                                                      | Web, React Native, Node, Vue, Svelte |
| `@chathouse/threads-core` | Framework-agnostic Cloud Threads TypeScript client                                                                                   | Web, React Native, Node, Vue, Svelte |

---

## Typed Custom Metadata

Augment `ChatHouseMetadataRegistry` once in your app to get end-to-end autocomplete for custom metadata across every hook and client method:

```ts
declare module "@chathouse/shared" {
  interface ChatHouseMetadataRegistry {
    ChatMessageMetadata: { ticketId?: string; priority?: "low" | "urgent" };
    ChatChannelMetadata: { orderId?: string };
    ThreadCommentMetadata: { badge?: "author" | "mod" };
  }
}
```

---

## Testing & Storybook

Use `@chathouse/react/testing` to render components and hooks offline without network calls:

```tsx
import { MockChatProvider } from "@chathouse/react/testing";
import { ChatApp } from "@chathouse/react-ui";

export function ChatStory() {
  return (
    <MockChatProvider
      seed={{
        conversations: [{ channelId: "1", name: "Support" }],
        messagesByChannel: {
          "1": [
            {
              id: "101",
              channelId: "1",
              senderId: "agent",
              content: "How can we help?",
            },
          ],
        },
      }}
    >
      <ChatApp initialChannelId="1" />
    </MockChatProvider>
  );
}
```

---

## Local Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```
