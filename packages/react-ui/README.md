# `@chathouse/react-ui`

Pre-styled drop-in components and unstyled accessible UI primitives for **ChatHouse Cloud Chat** and **Cloud Threads**.

## Installation

```bash
npm install @chathouse/react @chathouse/react-ui
```

## Drop-In Components

Import the optional stylesheet once (`import "@chathouse/react-ui/styles.css"`):

- `<ChatApp />` — Responsive split-pane inbox + chat room (controlled or uncontrolled).
- `<ChatInbox />` — Conversation list with search, unread badges, receipts, presence dots, and live typing indicators.
- `<ChatRoom />` — Message timeline, jump-to-reply highlight, voice notes, image lightbox, reactions, and composer.
- `<ThreadView />` — Nested threaded comments with sorting, voting, attachments, reporting, and custom badge/metadata render slots.

## Headless Primitives

Import unstyled, accessible primitives from `@chathouse/react-ui/primitives`:

- `Chat.Room`, `Chat.MessageList`, `Chat.Message`, `Chat.MessageReplyPreview`, `Chat.MessageAttachments`, `Chat.ReactionPicker`, `Chat.MessageActions`, `Chat.TypingIndicator`, `Chat.ReadObserver`, `Chat.Composer`, `Chat.ConnectionBanner`
- `Thread.Root`, `Thread.SortSelect`, `Thread.Branch`, `Thread.Comment`, `Thread.CommentAttachments`, `Thread.VoteControls`, `Thread.Composer`, `Thread.ReportDialog`

## Documentation

See the full repository documentation at [github.com/icusxz/chathouse-ts](https://github.com/icusxz/chathouse-ts).
