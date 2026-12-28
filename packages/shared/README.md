# `@chathouse/shared`

Shared error classes, session contracts, storage adapters, attachment validation helpers, and TypeScript metadata augmentation types used across all ChatHouse JavaScript/TypeScript SDKs.

## Installation

```bash
npm install @chathouse/shared
```

Most applications should install `@chathouse/react` (for React) or `@chathouse/chat-core` / `@chathouse/threads-core` (for framework-agnostic usage), which re-export the relevant helpers automatically.

## Key Exports

- `ChatHouseError` — Typed error class with cross-bundle `instanceof` support.
- `createWebStorage`, `createMemoryStorage` — Pluggable `StorageAdapter` implementations.
- `validateStagedFiles`, `validateAttachmentInputs`, `isMimeAllowed`, `formatBytes`, `summarizeAttachments` — Client-side attachment helpers.
- `ChatHouseMetadataRegistry` — Module-augmentation interface for strongly typing custom channel, message, user, thread, and comment metadata.

## Documentation

See the full repository documentation at [github.com/icusxz/chathouse-ts](https://github.com/icusxz/chathouse-ts).
