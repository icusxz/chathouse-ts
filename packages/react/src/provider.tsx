import type { ReactNode } from "react";
import { ChatClient, type ChatClientOptions } from "@chathouse/chat-core";
import { ChatProvider } from "@chathouse/chat-react";
import {
  ThreadsClient,
  type ThreadsClientOptions,
} from "@chathouse/threads-core";
import { ThreadsProvider } from "@chathouse/threads-react";

export interface ChatHouseProviderProps {
  /** ChatHouse Cloud Chat client instance or configuration. */
  chat?: ChatClient | ChatClientOptions;
  /** ChatHouse Cloud Threads client instance or configuration. */
  threads?: ThreadsClient | ThreadsClientOptions;
  children: ReactNode;
}

function isChatClient(v: ChatClient | ChatClientOptions): v is ChatClient {
  return (
    v instanceof ChatClient ||
    ("connect" in v && typeof v.connect === "function")
  );
}

function isThreadsClient(
  v: ThreadsClient | ThreadsClientOptions,
): v is ThreadsClient {
  return (
    v instanceof ThreadsClient ||
    ("getThread" in v && typeof v.getThread === "function")
  );
}

/**
 * Unified root provider for applications using ChatHouse Cloud Chat, Cloud Threads, or both.
 */
export function ChatHouseProvider({
  chat,
  threads,
  children,
}: ChatHouseProviderProps) {
  let content = children;

  if (threads) {
    content = isThreadsClient(threads) ? (
      <ThreadsProvider client={threads}>{content}</ThreadsProvider>
    ) : (
      <ThreadsProvider {...threads}>{content}</ThreadsProvider>
    );
  }

  if (chat) {
    content = isChatClient(chat) ? (
      <ChatProvider client={chat}>{content}</ChatProvider>
    ) : (
      <ChatProvider {...chat}>{content}</ChatProvider>
    );
  }

  return <>{content}</>;
}
