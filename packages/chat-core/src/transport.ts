import {
  ChatHouseError,
  type Logger,
  type PlatformAdapter,
} from "@chathouse/shared";
import {
  classifyProtocolError,
  type HttpClient,
} from "@chathouse/shared/internal";
import {
  decodeServerFrame,
  encodeClientFrame,
  encodeRawClientFrame,
  extractClientSeq,
  type ClientFrame,
  type ClientFramePayloadInit,
  type ServerFrame,
} from "./codec";
import type { ChatStatus } from "./types";

const TERMINAL_CLOSE_DISPLACED = 4008;
const TERMINAL_CLOSE_SERVER_DISCONNECT = 4002;
const TERMINAL_CLOSE_POLICY_VIOLATION = 1008;
const CLOSE_MESSAGE_TOO_BIG = 1009;
const CLOSE_CCU_OVERLOADED = 4029;
const CCU_OVERLOAD_BACKOFF_MS = 5_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 30_000;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const BASE_RECONNECT_MS = 500;
const MAX_RECONNECT_MS = 30_000;

type ServerPayloadMap = {
  [
    P in Exclude<ServerFrame["payload"], { case: undefined }> as P["case"]
  ]: P["value"];
};

interface PendingRpc {
  expectedCase: keyof ServerPayloadMap;
  resolve: (frame: ServerFrame) => void;
  reject: (err: ChatHouseError) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ChatTransportHandlers {
  onStatusChange: (
    status: ChatStatus,
    previousStatus: ChatStatus,
    error: ChatHouseError | null,
  ) => void;
  onConnected: (isReconnect: boolean) => void;
  onDisconnected: (closeCode: number | null) => void;
  onServerEvent: (frame: ServerFrame) => void;
  onHeartbeatPong: (latencyMs: number, serverTimestampMs: bigint) => void;
}

export interface ChatTransportOptions {
  baseUrl: string;
  /** Optional explicit WebSocket base URL (defaults to `baseUrl` with `http(s)` -> `ws(s)`). */
  wsUrl?: string;
  http: HttpClient;
  platform: PlatformAdapter;
  logger: Logger;
  rpcTimeoutMs?: number;
  handlers: ChatTransportHandlers;
}

interface ConnectTokenResponse {
  connectToken: string;
  expiresAt: string;
}

/**
 * Internal realtime WebSocket transport for Cloud Chat.
 * Handles connection authentication, request correlation, heartbeats, and reconnect backoff.
 * @internal
 */
export class ChatTransport {
  private readonly baseUrl: string;
  private readonly wsUrlOverride?: string;
  private readonly http: HttpClient;
  private readonly platform: PlatformAdapter;
  private readonly logger: Logger;
  private readonly rpcTimeoutMs: number;
  private readonly handlers: ChatTransportHandlers;

  private ws: WebSocket | null = null;
  private status: ChatStatus = "idle";
  private manualDisconnect = false;
  private destroyed = false;
  private hasConnectedOnce = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectInFlight: Promise<void> | null = null;

  private heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS;
  private heartbeatTimeoutMs = DEFAULT_HEARTBEAT_TIMEOUT_MS;
  private maxFrameSizeBytes: number | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastPongAt = 0;
  private latencyMs: number | null = null;
  private lastServerTimestampMs: bigint | null = null;

  private nextSeq = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private readonly rawListeners = new Set<(frame: ServerFrame) => void>();
  private unsubOnline: (() => void) | null = null;

  constructor(options: ChatTransportOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.wsUrlOverride = options.wsUrl?.replace(/\/+$/, "");
    this.http = options.http;
    this.platform = options.platform;
    this.logger = options.logger;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.handlers = options.handlers;

    this.unsubOnline = this.platform.onOnline(() => {
      if (this.destroyed || this.manualDisconnect) return;
      if (this.status === "reconnecting") {
        this.logger.debug("Network online detected; reconnecting immediately");
        this.clearReconnectTimer();
        this.reconnectAttempt = 0;
        void this.connect();
      }
    });
  }

  getStatus(): ChatStatus {
    return this.status;
  }

  getLatencyMs(): number | null {
    return this.latencyMs;
  }

  getLastServerTimestampMs(): bigint | null {
    return this.lastServerTimestampMs;
  }

  isConnected(): boolean {
    return (
      this.status === "connected" &&
      this.ws !== null &&
      this.ws.readyState === 1
    );
  }

  setHeartbeatTiming(intervalMs: number, timeoutMs: number): void {
    this.heartbeatIntervalMs = Math.max(2_000, intervalMs);
    this.heartbeatTimeoutMs = Math.max(this.heartbeatIntervalMs * 2, timeoutMs);
    if (this.isConnected()) {
      this.startHeartbeat();
    }
  }

  setMaxFrameSizeBytes(limitBytes: number | null): void {
    this.maxFrameSizeBytes = limitBytes && limitBytes > 0 ? limitBytes : null;
  }

  private assertFrameWithinLimit(bytes: Uint8Array): void {
    if (
      this.maxFrameSizeBytes !== null &&
      bytes.byteLength > this.maxFrameSizeBytes
    ) {
      throw new ChatHouseError({
        code: "VALIDATION_ERROR",
        message: `Message payload size (${bytes.byteLength} bytes) exceeds limit of ${this.maxFrameSizeBytes} bytes.`,
        retryable: false,
      });
    }
  }

  /** Subscribes to every decoded `ServerFrame` (low-level escape hatch). */
  onRawFrame(listener: (frame: ServerFrame) => void): () => void {
    this.rawListeners.add(listener);
    return () => {
      this.rawListeners.delete(listener);
    };
  }

  /** Sends an encoded frame over the active connection. */
  sendRawFrame(frame: Uint8Array | ClientFrame): void {
    if (!this.ws || this.ws.readyState !== 1) {
      throw new ChatHouseError({
        code: "NOT_CONNECTED",
        message: "Cannot send frame while WebSocket is not connected.",
        retryable: true,
      });
    }
    const bytes =
      frame instanceof Uint8Array ? frame : encodeRawClientFrame(frame);
    this.assertFrameWithinLimit(bytes);
    this.ws.send(bytes);
  }

  /** Sends an uncorrelated fire-and-forget `ClientFrame` (e.g. `TypingIndicator`, `HeartbeatPing`). */
  sendFireAndForget(payload: ClientFramePayloadInit): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    const seq = this.allocateSeq();
    const bytes = encodeClientFrame(seq, payload);
    this.assertFrameWithinLimit(bytes);
    this.ws.send(bytes);
  }

  /** Sends a correlated `ClientFrame` and awaits the matching `ServerFrame` Ack/Response. */
  request<K extends keyof ServerPayloadMap>(
    payload: ClientFramePayloadInit,
    expectedCase: K,
    timeoutMs = this.rpcTimeoutMs,
  ): Promise<ServerPayloadMap[K]> {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(
        new ChatHouseError({
          code: "NOT_CONNECTED",
          message: "Cannot send request while WebSocket is not connected.",
          retryable: true,
        }),
      );
    }

    const seq = this.allocateSeq();
    const bytes = encodeClientFrame(seq, payload);
    try {
      this.assertFrameWithinLimit(bytes);
    } catch (err) {
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(seq);
        reject(
          new ChatHouseError({
            code: "TIMEOUT",
            message: `Realtime request timed out after ${timeoutMs}ms`,
            retryable: true,
          }),
        );
      }, timeoutMs);

      this.pendingRpcs.set(seq, {
        expectedCase,
        timer,
        resolve: (frame) => {
          if (frame.payload.case === expectedCase) {
            resolve(frame.payload.value as ServerPayloadMap[K]);
          } else {
            reject(
              new ChatHouseError({
                code: "INTERNAL_ERROR",
                message: "Unexpected realtime response from server",
              }),
            );
          }
        },
        reject,
      });

      try {
        this.ws!.send(bytes);
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(seq);
        reject(
          new ChatHouseError({
            code: "NETWORK_ERROR",
            message: "Failed to write WebSocket frame",
            cause: err,
            retryable: true,
          }),
        );
      }
    });
  }

  sendHeartbeatPingNow(): void {
    if (!this.isConnected()) return;
    this.sendFireAndForget({
      case: "heartbeatPing",
      value: { clientTimestampMs: BigInt(this.platform.now()) },
    });
  }

  async connect(): Promise<void> {
    if (this.destroyed) {
      throw new ChatHouseError({
        code: "ABORTED",
        message: "ChatClient has been destroyed.",
      });
    }
    if (this.isConnected()) return;
    if (this.connectInFlight) return this.connectInFlight;

    this.manualDisconnect = false;
    this.clearReconnectTimer();

    const isReconnect = this.hasConnectedOnce;
    this.transitionStatus(isReconnect ? "reconnecting" : "connecting", null);

    const run = this.openSocketOnce(isReconnect).finally(() => {
      this.connectInFlight = null;
    });
    this.connectInFlight = run;
    return run;
  }

  disconnect(code = 1000, reason = "Client disconnect"): void {
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.rejectAllPending(
      new ChatHouseError({
        code: "NOT_CONNECTED",
        message: "Connection closed by client.",
        retryable: false,
      }),
    );

    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      this.detachSocketHandlers(sock);
      try {
        if (sock.readyState === 0 || sock.readyState === 1) {
          sock.close(code, reason);
        }
      } catch {
        // ignore close errors
      }
      this.handlers.onDisconnected(code);
    }

    this.transitionStatus("disconnected", null);
  }

  destroy(): void {
    this.destroyed = true;
    this.unsubOnline?.();
    this.unsubOnline = null;
    this.rawListeners.clear();
    this.disconnect(1000, "Client destroyed");
  }

  private async openSocketOnce(isReconnect: boolean): Promise<void> {
    let connectToken: string;
    try {
      const tokenRes = await this.http.post<ConnectTokenResponse>(
        "/v1/connect-tokens",
        {},
      );
      connectToken = tokenRes.connectToken;
    } catch (err) {
      const wrapped =
        err instanceof ChatHouseError
          ? err
          : new ChatHouseError({
              code: "NETWORK_ERROR",
              message: "Failed to initialize realtime connection",
              cause: err,
              retryable: true,
            });
      this.logger.warn("Connect token exchange failed", {
        error: wrapped.message,
      });
      if (this.destroyed || this.manualDisconnect) {
        throw wrapped;
      }
      if (!wrapped.retryable) {
        this.transitionStatus("disconnected", wrapped);
        throw wrapped;
      }
      this.scheduleReconnect(wrapped);
      throw wrapped;
    }

    if (this.destroyed || this.manualDisconnect) return;

    const wsUrl = this.buildWebSocketUrl(connectToken);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = this.platform.createWebSocket(wsUrl);
      ws.binaryType = "arraybuffer";
      this.ws = ws;

      const onOpen = () => {
        if (this.ws !== ws) return;
        settled = true;
        this.reconnectAttempt = 0;
        this.hasConnectedOnce = true;
        this.lastPongAt = this.platform.now();
        this.transitionStatus("connected", null);
        this.startHeartbeat();
        this.sendHeartbeatPingNow();
        this.handlers.onConnected(isReconnect);
        resolve();
      };

      const onMessage = (evt: MessageEvent) => {
        if (this.ws !== ws) return;
        void this.handleRawMessage(evt.data);
      };

      const onError = () => {
        // Browsers emit `error` followed immediately by `close`; defer handling to `close`.
        this.logger.debug("WebSocket error event received");
      };

      const onClose = (evt: CloseEvent) => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.detachSocketHandlers(ws);
        this.stopHeartbeat();

        const code = typeof evt.code === "number" ? evt.code : 1006;
        const reason = evt.reason || "";
        this.logger.info(`WebSocket closed (code=${code}, reason=${reason})`);

        const closeErr = this.buildCloseError(code, reason);
        this.rejectAllPending(closeErr);
        this.handlers.onDisconnected(code);

        if (!settled) {
          settled = true;
          reject(closeErr);
        }

        if (this.destroyed || this.manualDisconnect) {
          this.transitionStatus("disconnected", null);
          return;
        }

        // Terminal close codes suppress automatic reconnection.
        if (code === TERMINAL_CLOSE_DISPLACED) {
          this.transitionStatus("displaced", closeErr);
          return;
        }
        if (code === TERMINAL_CLOSE_SERVER_DISCONNECT) {
          this.transitionStatus("disconnected_by_server", closeErr);
          return;
        }
        if (code === TERMINAL_CLOSE_POLICY_VIOLATION) {
          this.transitionStatus("disconnected", closeErr);
          return;
        }

        this.scheduleReconnect(closeErr);
      };

      ws.onopen = onOpen;
      ws.onmessage = onMessage;
      ws.onerror = onError;
      ws.onclose = onClose;
    });
  }

  private async handleRawMessage(data: unknown): Promise<void> {
    let bytes: Uint8Array;
    if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else if (typeof Blob !== "undefined" && data instanceof Blob) {
      bytes = new Uint8Array(await data.arrayBuffer());
    } else {
      return;
    }

    let frame: ServerFrame;
    try {
      frame = decodeServerFrame(bytes);
    } catch (err) {
      this.logger.warn("Failed to decode ServerFrame", { error: String(err) });
      return;
    }

    for (const rawListener of this.rawListeners) {
      try {
        rawListener(frame);
      } catch (err) {
        this.logger.warn("Raw frame listener error", { error: String(err) });
      }
    }

    if (frame.payload.case === "heartbeatPong") {
      const now = this.platform.now();
      this.lastPongAt = now;
      const clientTs = Number(frame.payload.value.clientTimestampMs);
      if (clientTs > 0 && now >= clientTs) {
        this.latencyMs = now - clientTs;
      }
      this.lastServerTimestampMs = frame.payload.value.serverTimestampMs;
      this.handlers.onHeartbeatPong(
        this.latencyMs ?? 0,
        frame.payload.value.serverTimestampMs,
      );
      return;
    }

    const seq = extractClientSeq(frame);
    if (seq !== null && seq > 0) {
      const pending = this.pendingRpcs.get(seq);
      if (pending) {
        this.pendingRpcs.delete(seq);
        clearTimeout(pending.timer);
        if (frame.payload.case === "error") {
          const protoErr = frame.payload.value;
          pending.reject(
            classifyProtocolError(protoErr.errorCode, protoErr.errorMessage),
          );
        } else {
          pending.resolve(frame);
        }
        return;
      }
    }

    // Unsolicited push events or uncorrelated server errors.
    this.handlers.onServerEvent(frame);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.lastPongAt = this.platform.now();
    this.heartbeatTimer = setInterval(() => {
      if (!this.isConnected()) return;
      const elapsed = this.platform.now() - this.lastPongAt;
      if (elapsed > this.heartbeatTimeoutMs) {
        this.logger.warn(
          `Heartbeat timeout (${elapsed}ms > ${this.heartbeatTimeoutMs}ms); forcing reconnect`,
        );
        try {
          this.ws?.close(4000, "Heartbeat timeout");
        } catch {
          // ignore
        }
        return;
      }
      this.sendHeartbeatPingNow();
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(error: ChatHouseError): void {
    if (this.destroyed || this.manualDisconnect) return;
    this.transitionStatus("reconnecting", error);
    this.clearReconnectTimer();

    const exp = Math.min(
      MAX_RECONNECT_MS,
      BASE_RECONNECT_MS * 2 ** this.reconnectAttempt,
    );
    const jittered = Math.round(exp * (0.75 + Math.random() * 0.5));
    const retryAfterMs =
      error.retryAfterMs !== undefined && error.retryAfterMs > 0
        ? Math.round(error.retryAfterMs * (1 + Math.random() * 0.15))
        : 0;
    const delayMs = Math.max(jittered, retryAfterMs);
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 10);

    this.logger.debug(`Scheduling WebSocket reconnect in ${delayMs}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.destroyed || this.manualDisconnect) return;
      void this.connect().catch(() => {
        // Error already logged & next reconnect already scheduled inside openSocketOnce.
      });
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private transitionStatus(
    next: ChatStatus,
    error: ChatHouseError | null,
  ): void {
    const prev = this.status;
    if (prev === next && error === null) return;
    this.status = next;
    this.handlers.onStatusChange(next, prev, error);
  }

  private buildCloseError(code: number, reason: string): ChatHouseError {
    if (code === TERMINAL_CLOSE_DISPLACED) {
      return new ChatHouseError({
        code: "SESSION_DISPLACED",
        message: reason || "Session displaced by another connection",
        protocolCode: code,
        retryable: false,
      });
    }
    if (code === TERMINAL_CLOSE_SERVER_DISCONNECT) {
      const isSuspended = reason.toLowerCase().includes("suspend");
      return new ChatHouseError({
        code: isSuspended ? "APP_SUSPENDED" : "DISCONNECTED_BY_SERVER",
        message: reason || "Disconnected by server",
        protocolCode: code,
        retryable: false,
      });
    }
    if (code === TERMINAL_CLOSE_POLICY_VIOLATION) {
      return new ChatHouseError({
        code: "VALIDATION_ERROR",
        message: reason || "Connection rejected by server policy",
        protocolCode: code,
        retryable: false,
      });
    }
    if (code === CLOSE_MESSAGE_TOO_BIG) {
      return new ChatHouseError({
        code: "VALIDATION_ERROR",
        message: reason || "Message payload exceeded server size limit",
        protocolCode: code,
        retryable: true,
      });
    }
    if (code === CLOSE_CCU_OVERLOADED) {
      return new ChatHouseError({
        code: "RATE_LIMITED",
        message: reason || "Application concurrent connection limit reached",
        protocolCode: code,
        retryable: true,
        retryAfterMs: CCU_OVERLOAD_BACKOFF_MS,
      });
    }
    if (code === 4009) {
      return new ChatHouseError({
        code: "NETWORK_ERROR",
        message:
          reason || "Connection closed due to backpressure; reconnecting",
        protocolCode: code,
        retryable: true,
      });
    }
    return new ChatHouseError({
      code: "NETWORK_ERROR",
      message: reason || "Realtime connection closed unexpectedly",
      protocolCode: code,
      retryable: true,
    });
  }

  private rejectAllPending(error: ChatHouseError): void {
    for (const pending of this.pendingRpcs.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingRpcs.clear();
  }

  private detachSocketHandlers(ws: WebSocket): void {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
  }

  private buildWebSocketUrl(connectToken: string): string {
    const rawBase = this.wsUrlOverride ?? this.baseUrl;
    let resolved = rawBase;
    if (!/^(https?|wss?):\/\//i.test(rawBase)) {
      const origin =
        typeof globalThis !== "undefined" &&
        "location" in globalThis &&
        globalThis.location?.origin
          ? globalThis.location.origin
          : "http://localhost";
      resolved = new URL(rawBase, origin).toString().replace(/\/+$/, "");
    }
    const wsBase = resolved
      .replace(/^http:\/\//i, "ws://")
      .replace(/^https:\/\//i, "wss://");
    return `${wsBase}/v1/websocket?token=${encodeURIComponent(connectToken)}`;
  }

  private allocateSeq(): number {
    const seq = this.nextSeq;
    this.nextSeq = this.nextSeq >= 0x7fffffff ? 1 : this.nextSeq + 1;
    return seq;
  }
}
