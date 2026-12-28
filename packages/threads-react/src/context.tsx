import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  type ReactNode,
} from "react";
import {
  createThreadsClient,
  type ThreadsClient,
  type ThreadsClientBehaviorOptions,
} from "@chathouse/threads-core";
import type {
  Logger,
  LogLevel,
  PlatformAdapter,
  SessionConfig,
} from "@chathouse/shared";

export const ThreadsClientContext = createContext<ThreadsClient | null>(null);

export type ThreadsProviderProps =
  | {
      client: ThreadsClient;
      children: ReactNode;
    }
  | {
      client?: undefined;
      baseUrl: string;
      session: SessionConfig;
      userId?: string;
      options?: ThreadsClientBehaviorOptions;
      platform?: Partial<PlatformAdapter>;
      logger?: LogLevel | Logger;
      children: ReactNode;
    };

/**
 * Provides a [`ThreadsClient`] instance to all descendant Threads hooks.
 *
 * Recreates and cleanly destroys owned clients whenever `baseUrl`, `userId`, or
 * `session.sessionKey` changes to guarantee full isolation across SPA account switches.
 */
export function ThreadsProvider(props: ThreadsProviderProps) {
  const isExternal = "client" in props && props.client !== undefined;
  const externalClient = isExternal ? props.client : undefined;
  const baseUrl = isExternal ? "" : props.baseUrl;
  const userId = isExternal ? "" : (props.userId ?? "");
  const sessionKey = isExternal ? "" : (props.session.sessionKey ?? "");

  const ownedClient = useMemo<ThreadsClient | null>(() => {
    if ("client" in props && props.client !== undefined) return null;
    return createThreadsClient({
      baseUrl: props.baseUrl,
      session: props.session,
      userId: props.userId,
      options: props.options,
      platform: props.platform,
      logger: props.logger,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalClient, baseUrl, userId, sessionKey]);

  useEffect(() => {
    if (!ownedClient) return;
    return () => {
      ownedClient.destroy();
    };
  }, [ownedClient]);

  const client = externalClient ?? ownedClient!;

  return (
    <ThreadsClientContext.Provider value={client}>
      {props.children}
    </ThreadsClientContext.Provider>
  );
}

export function useThreadsClient(): ThreadsClient {
  const client = useContext(ThreadsClientContext);
  if (!client) {
    throw new Error(
      "useThreadsClient() must be called inside a <ThreadsProvider> or <ChatHouseProvider>.",
    );
  }
  return client;
}
