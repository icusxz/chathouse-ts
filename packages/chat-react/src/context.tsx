import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  type ReactNode,
} from "react";
import {
  createChatClient,
  type ChatClient,
  type ChatClientBehaviorOptions,
} from "@chathouse/chat-core";
import type {
  Logger,
  LogLevel,
  PlatformAdapter,
  SessionConfig,
} from "@chathouse/shared";

export const ChatClientContext = createContext<ChatClient | null>(null);

export type ChatProviderProps =
  | {
      /** Pre-created `ChatClient` instance (lifecycle managed by the caller). */
      client: ChatClient;
      children: ReactNode;
    }
  | {
      client?: undefined;
      baseUrl: string;
      wsUrl?: string;
      session: SessionConfig;
      userId?: string;
      options?: ChatClientBehaviorOptions;
      platform?: Partial<PlatformAdapter>;
      logger?: LogLevel | Logger;
      children: ReactNode;
    };

/**
 * Provides a [`ChatClient`] instance to all descendant ChatHouse React hooks.
 *
 * When configured declaratively (`baseUrl` + `session`), automatically tears down
 * the previous client and instantiates an isolated client whenever `baseUrl`,
 * `wsUrl`, `userId`, or `session.sessionKey` changes—preventing cross-account state/socket
 * leaks during SPA user switches.
 */
export function ChatProvider(props: ChatProviderProps) {
  const isExternal = "client" in props && props.client !== undefined;
  const externalClient = isExternal ? props.client : undefined;
  const baseUrl = isExternal ? "" : props.baseUrl;
  const wsUrl = isExternal ? "" : (props.wsUrl ?? "");
  const userId = isExternal ? "" : (props.userId ?? "");
  const sessionKey = isExternal ? "" : (props.session.sessionKey ?? "");

  const ownedClient = useMemo<ChatClient | null>(() => {
    if ("client" in props && props.client !== undefined) return null;
    return createChatClient({
      baseUrl: props.baseUrl,
      wsUrl: props.wsUrl,
      session: props.session,
      userId: props.userId,
      options: props.options,
      platform: props.platform,
      logger: props.logger,
    });
    // Recreate owned client cleanly whenever target endpoint or authenticated user identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalClient, baseUrl, wsUrl, userId, sessionKey]);

  useEffect(() => {
    if (!ownedClient) return;
    return () => {
      ownedClient.destroy();
    };
  }, [ownedClient]);

  const client = externalClient ?? ownedClient!;

  return (
    <ChatClientContext.Provider value={client}>
      {props.children}
    </ChatClientContext.Provider>
  );
}

/** Returns the active [`ChatClient`] from the nearest [`ChatProvider`]. */
export function useChatClient(): ChatClient {
  const client = useContext(ChatClientContext);
  if (!client) {
    throw new Error(
      "useChatClient() must be called inside a <ChatProvider> or <ChatHouseProvider>.",
    );
  }
  return client;
}
