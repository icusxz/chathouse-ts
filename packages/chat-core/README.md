# `@chathouse/chat-core`

Framework-agnostic TypeScript client for **ChatHouse Cloud Chat** — works in Web browsers, Vanilla JS, Vue, Svelte, Solid, React Native, and Node.js.

## Installation

```bash
npm install @chathouse/chat-core
```

## Quick Start

```ts
import { createChatClient } from "@chathouse/chat-core";

const client = createChatClient({
  baseUrl: "https://chat.example.com",
  userId: "user_123",
  session: {
    getSession: () =>
      fetch("/api/chat/session", { method: "POST" }).then((r) => r.json()),
  },
});

const unsub = client.subscribe(() => {
  console.log("Conversations:", client.getConversations());
});

await client.fetchConversations();
const { channelId } = await client.createDm("seller_emma");
await client.sendMessage(channelId, { text: "Hello!" });
```

## Features

- Managed realtime connection with automatic reconnection and offline catch-up (`syncChannel`).
- Flexible channel subscriptions (`active`, `inbox`, and `background` modes) that keep bandwidth low.
- Built-in file, image, and voice-note attachments with upload progress and idempotent retries.
- Public read getters (`getConversations`, `getMessages`, `getPresence`, `getTypingUsers`, `getChannelMembers`, `getConfig`, `getCurrentUser`) alongside `subscribe()` and typed `on()` event listeners.

## Documentation

See the full repository documentation at [github.com/icusxz/chathouse-ts](https://github.com/icusxz/chathouse-ts).
