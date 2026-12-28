/**
 * Standardized error codes returned by ChatHouse SDKs.
 */
export type ChatHouseErrorCode =
  | "AUTH_UNAUTHORIZED"
  | "AUTH_FORBIDDEN"
  | "USER_SUSPENDED"
  | "APP_SUSPENDED"
  | "NOT_FOUND"
  | "VALIDATION_ERROR"
  | "RATE_LIMITED"
  | "CHANNEL_OVERLOADED"
  | "ATTACHMENT_FAILED"
  | "EDIT_WINDOW_EXPIRED"
  | "DELETE_WINDOW_EXPIRED"
  | "SESSION_DISPLACED"
  | "DISCONNECTED_BY_SERVER"
  | "NOT_CONNECTED"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "ABORTED"
  | "INTERNAL_ERROR";

export interface ChatHouseErrorOptions {
  code: ChatHouseErrorCode;
  message: string;
  retryable?: boolean;
  httpStatus?: number;
  /** Documented realtime error or WebSocket close code, when applicable. */
  protocolCode?: number;
  retryAfterMs?: number;
  cause?: unknown;
}

const DEFAULT_RETRYABLE: Record<ChatHouseErrorCode, boolean> = {
  AUTH_UNAUTHORIZED: false,
  AUTH_FORBIDDEN: false,
  USER_SUSPENDED: false,
  APP_SUSPENDED: false,
  NOT_FOUND: false,
  VALIDATION_ERROR: false,
  RATE_LIMITED: true,
  CHANNEL_OVERLOADED: true,
  ATTACHMENT_FAILED: false,
  EDIT_WINDOW_EXPIRED: false,
  DELETE_WINDOW_EXPIRED: false,
  SESSION_DISPLACED: false,
  DISCONNECTED_BY_SERVER: false,
  NOT_CONNECTED: true,
  NETWORK_ERROR: true,
  TIMEOUT: true,
  ABORTED: false,
  INTERNAL_ERROR: true,
};

const CHATHOUSE_ERROR_BRAND = Symbol.for("@chathouse/shared/ChatHouseError");

export class ChatHouseError extends Error {
  readonly code: ChatHouseErrorCode;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly protocolCode?: number;
  readonly retryAfterMs?: number;

  constructor(options: ChatHouseErrorOptions) {
    super(options.message, { cause: options.cause });
    this.name = "ChatHouseError";
    this.code = options.code;
    this.retryable = options.retryable ?? DEFAULT_RETRYABLE[options.code];
    this.httpStatus = options.httpStatus;
    this.protocolCode = options.protocolCode;
    this.retryAfterMs = options.retryAfterMs;
    Object.defineProperty(this, CHATHOUSE_ERROR_BRAND, {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }

  static override [Symbol.hasInstance](value: unknown): boolean {
    return (
      typeof value === "object" &&
      value !== null &&
      (value as Record<symbol, unknown>)[CHATHOUSE_ERROR_BRAND] === true
    );
  }

  static isChatHouseError(value: unknown): value is ChatHouseError {
    return ChatHouseError[Symbol.hasInstance](value);
  }
}

export function classifyHttpError(
  status: number,
  message: string,
  retryAfterMs?: number,
  cause?: unknown,
): ChatHouseError {
  const lower = message.toLowerCase();
  let code: ChatHouseErrorCode;
  if (status === 401) {
    code = "AUTH_UNAUTHORIZED";
  } else if (status === 403) {
    if (lower.includes("app") && lower.includes("suspend")) {
      code = "APP_SUSPENDED";
    } else if (lower.includes("suspend")) {
      code = "USER_SUSPENDED";
    } else {
      code = "AUTH_FORBIDDEN";
    }
  } else if (status === 404) {
    code = "NOT_FOUND";
  } else if (status === 400 || status === 413 || status === 422) {
    code = "VALIDATION_ERROR";
  } else if (status === 429) {
    code = "RATE_LIMITED";
  } else {
    code = "INTERNAL_ERROR";
  }

  return new ChatHouseError({
    code,
    message,
    httpStatus: status,
    retryAfterMs,
    cause,
  });
}

/**
 * Maps realtime protocol error codes to a [`ChatHouseError`].
 * @internal
 */
export function classifyProtocolError(
  protocolCode: number,
  message: string,
): ChatHouseError {
  let code: ChatHouseErrorCode;
  switch (protocolCode) {
    case 4001:
      code = "RATE_LIMITED";
      break;
    case 4002:
    case 4006:
    case 4008:
      code = "VALIDATION_ERROR";
      break;
    case 4003:
      code = "AUTH_UNAUTHORIZED";
      break;
    case 4004:
      code = "NOT_FOUND";
      break;
    case 4005:
      code = "AUTH_FORBIDDEN";
      break;
    case 4007:
      code = "ATTACHMENT_FAILED";
      break;
    case 4011:
      code = "EDIT_WINDOW_EXPIRED";
      break;
    case 4012:
      code = "DELETE_WINDOW_EXPIRED";
      break;
    case 4013:
      code = "CHANNEL_OVERLOADED";
      break;
    default:
      code = "INTERNAL_ERROR";
      break;
  }

  return new ChatHouseError({
    code,
    message: message || "Realtime request failed",
    protocolCode,
  });
}

export function parseRetryAfterMs(
  headerValue: string | null,
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}
