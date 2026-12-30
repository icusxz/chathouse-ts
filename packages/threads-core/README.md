# `@chathouse/threads-core`

Framework-agnostic TypeScript client for **ChatHouse Cloud Threads** — nested discussions, product reviews, Q&A, optimistic voting, attachments, and content reporting.

## Installation

```bash
npm install @chathouse/threads-core
```

## Quick Start

```ts
import { createThreadsClient } from "@chathouse/threads-core";

const client = createThreadsClient({
  baseUrl: "https://threads.example.com",
  userId: "user_123",
  session: {
    getSession: () =>
      fetch("/api/threads/session", { method: "POST" }).then((r) => r.json()),
  },
});

await client.initThread("product-42", { title: "Product Reviews" });
await client.postComment("product-42", { body: "Great quality!" });
const comments = client.getComments("product-42", { sort: "top" });
```

## Documentation

See the full repository documentation at [github.com/icusxz/chathouse-ts](https://github.com/icusxz/chathouse-ts).
