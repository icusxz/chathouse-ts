export type LogLevel = "silent" | "error" | "warn" | "info" | "debug";

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

export function createLogger(
  prefix: string,
  levelOrCustom: LogLevel | Logger = "warn",
): Logger {
  if (typeof levelOrCustom === "object" && levelOrCustom !== null) {
    return levelOrCustom;
  }
  const threshold = LOG_LEVEL_WEIGHT[levelOrCustom];
  const emit = (
    method: "debug" | "info" | "warn" | "error",
    minWeight: number,
    message: string,
    meta?: Record<string, unknown>,
  ) => {
    if (threshold < minWeight) return;
    if (meta !== undefined) {
      console[method](`[${prefix}] ${message}`, meta);
    } else {
      console[method](`[${prefix}] ${message}`);
    }
  };
  return {
    debug: (m, meta) => emit("debug", 4, m, meta),
    info: (m, meta) => emit("info", 3, m, meta),
    warn: (m, meta) => emit("warn", 2, m, meta),
    error: (m, meta) => emit("error", 1, m, meta),
  };
}

/**
 * Platform-agnostic key-value storage driver (works with memory, `localStorage`,
 * `sessionStorage`, or React Native `AsyncStorage`).
 */
export interface StorageAdapter {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

export function createMemoryStorage(): StorageAdapter {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

export function createWebStorage(
  kind: "local" | "session" = "local",
): StorageAdapter {
  const fallback = createMemoryStorage();
  const resolveStorage = (): Storage | null => {
    if (typeof globalThis === "undefined") return null;
    try {
      const target =
        kind === "local" ? globalThis.localStorage : globalThis.sessionStorage;
      return target ?? null;
    } catch {
      return null;
    }
  };
  return {
    getItem(key) {
      const store = resolveStorage();
      if (!store) return fallback.getItem(key);
      try {
        return store.getItem(key);
      } catch {
        return fallback.getItem(key);
      }
    },
    setItem(key, value) {
      const store = resolveStorage();
      if (!store) return fallback.setItem(key, value);
      try {
        store.setItem(key, value);
      } catch {
        fallback.setItem(key, value);
      }
    },
    removeItem(key) {
      const store = resolveStorage();
      if (!store) return fallback.removeItem(key);
      try {
        store.removeItem(key);
      } catch {
        fallback.removeItem(key);
      }
    },
  };
}

export type VisibilityState = "visible" | "hidden";

/**
 * Platform boundary enabling identical `@chathouse/*-core` packages to run cleanly
 * on Web Browsers, Next.js SSR, React Native, Node.js, and unit tests.
 */
export interface PlatformAdapter {
  fetch: typeof globalThis.fetch;
  createWebSocket: (url: string) => WebSocket;
  now: () => number;
  randomId: () => string;
  getVisibilityState: () => VisibilityState;
  onVisibilityChange: (
    listener: (state: VisibilityState) => void,
  ) => () => void;
  onOnline: (listener: () => void) => () => void;
  createObjectUrl: (blob: Blob) => string;
  revokeObjectUrl: (url: string) => void;
}

export function generateId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createDefaultPlatformAdapter(
  overrides?: Partial<PlatformAdapter>,
): PlatformAdapter {
  const defaultAdapter: PlatformAdapter = {
    fetch: (input, init) => globalThis.fetch(input, init),
    createWebSocket: (url) => {
      if (typeof globalThis.WebSocket === "undefined") {
        throw new Error("Global WebSocket is unavailable in this environment.");
      }
      return new globalThis.WebSocket(url);
    },
    now: () => Date.now(),
    randomId: generateId,
    getVisibilityState: () => {
      if (typeof document === "undefined") return "visible";
      return document.visibilityState === "hidden" ? "hidden" : "visible";
    },
    onVisibilityChange: (listener) => {
      if (typeof document === "undefined") return () => {};
      const handler = () => {
        listener(document.visibilityState === "hidden" ? "hidden" : "visible");
      };
      document.addEventListener("visibilitychange", handler);
      return () => document.removeEventListener("visibilitychange", handler);
    },
    onOnline: (listener) => {
      if (typeof window === "undefined") return () => {};
      window.addEventListener("online", listener);
      return () => window.removeEventListener("online", listener);
    },
    createObjectUrl: (blob) => URL.createObjectURL(blob),
    revokeObjectUrl: (url) => URL.revokeObjectURL(url),
  };

  return { ...defaultAdapter, ...overrides };
}
