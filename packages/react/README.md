# `@chathouse/react`

Official unified React SDK for **ChatHouse Cloud Chat** and **Cloud Threads**.

## Installation

```bash
npm install @chathouse/react
# Optional drop-in & unstyled UI components:
npm install @chathouse/react-ui
```

## Quick Start

```tsx
import { ChatHouseProvider, createWebStorage } from "@chathouse/react";
import { ChatApp } from "@chathouse/react-ui";
import "@chathouse/react-ui/styles.css";

export function App({ userId }: { userId: string }) {
  return (
    <ChatHouseProvider
      chat={{
        baseUrl: process.env.NEXT_PUBLIC_CHAT_SERVER_URL!,
        userId,
        session: {
          sessionKey: userId,
          storage: createWebStorage("local"),
          getSession: () =>
            fetch("/api/chat/session", { method: "POST" }).then((r) =>
              r.json(),
            ),
        },
      }}
    >
      <ChatApp />
    </ChatHouseProvider>
  );
}
```

## Entry Points

- `@chathouse/react` — Unified `<ChatHouseProvider>` + all Chat and Threads hooks.
- `@chathouse/react/chat` — Chat-only React hooks and provider.
- `@chathouse/react/threads` — Threads-only React hooks and provider.
- `@chathouse/react/testing` — `MockChatProvider` and `MockThreadsProvider` test utilities.

## Documentation

See the full repository documentation at [github.com/icusxz/chathouse-ts](https://github.com/icusxz/chathouse-ts).
