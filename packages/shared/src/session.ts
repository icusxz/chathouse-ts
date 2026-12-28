import { ChatHouseError, classifyHttpError, parseRetryAfterMs } from "./errors";
import {
  createMemoryStorage,
  type Logger,
  type PlatformAdapter,
  type StorageAdapter,
} from "./platform";

export interface SessionGrant {
  sessionToken: string;
  /** ISO-8601 UTC expiry timestamp. Optional when returning a raw token string. */
  expiresAt?: string;
  /** ISO-8601 UTC timestamp when automatic session refresh becomes eligible. */
  refreshAfter?: string;
  /** ISO-8601 UTC absolute maximum session lifetime. */
  maxExpiresAt?: string;
}

export type SessionMintReason = "initial" | "expired" | "unauthorized";

export interface SessionConfig {
  /**
   * Callback that asks your backend for a fresh ChatHouse user session token.
   * Called on initial connect, when a session reaches its maximum lifetime, or if renewal fails.
   */
  getSession?: (ctx: {
    reason: SessionMintReason;
  }) => Promise<SessionGrant | string>;
  /**
   * Static session token shorthand for prototypes, scripts, and tests.
   * Production apps should provide `getSession` so sessions renew automatically.
   */
  token?: string;
  /**
   * Identity key (such as your current user ID) used to isolate cached sessions
   * cleanly when users switch accounts.
   */
  sessionKey?: string;
  /** Persistence adapter (defaults to in-memory storage; opt into web or React Native storage). */
  storage?: StorageAdapter;
  /** Called when authentication cannot be recovered (e.g. expired credentials or suspended user). */
  onAuthFailure?: (error: ChatHouseError) => void;
  /** Called whenever a session token is acquired, refreshed, or cleared. */
  onSessionChange?: (grant: ResolvedSession | null) => void;
}

export interface ResolvedSession {
  sessionToken: string;
  expiresAtMs: number | null;
  refreshAfterMs: number | null;
  maxExpiresAtMs: number | null;
}

function parseIsoMs(iso?: string): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

function normalizeGrant(raw: SessionGrant | string): ResolvedSession {
  if (typeof raw === "string") {
    return {
      sessionToken: raw,
      expiresAtMs: null,
      refreshAfterMs: null,
      maxExpiresAtMs: null,
    };
  }
  return {
    sessionToken: raw.sessionToken,
    expiresAtMs: parseIsoMs(raw.expiresAt),
    refreshAfterMs: parseIsoMs(raw.refreshAfter),
    maxExpiresAtMs: parseIsoMs(raw.maxExpiresAt),
  };
}

/** Safety margin subtracted from `expiresAt` / `maxExpiresAt` to avoid edge-of-expiry races. */
const EXPIRY_SKEW_MS = 15_000;

/**
 * Internal single-flight session lifecycle manager shared by Cloud Chat and Cloud Threads.
 * @internal
 */
export class SessionManager {
  private readonly service: "chat" | "threads";
  private readonly baseUrl: string;
  private readonly config: SessionConfig;
  private readonly storage: StorageAdapter;
  private readonly platform: PlatformAdapter;
  private readonly logger: Logger;

  private current: ResolvedSession | null = null;
  private hydratedFromStorage = false;
  private inflight: Promise<ResolvedSession> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingRefreshOnVisible = false;
  private unsubVisibility: (() => void) | null = null;
  private destroyed = false;

  constructor(options: {
    service: "chat" | "threads";
    baseUrl: string;
    config: SessionConfig;
    platform: PlatformAdapter;
    logger: Logger;
  }) {
    this.service = options.service;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.config = options.config;
    this.storage = options.config.storage ?? createMemoryStorage();
    this.platform = options.platform;
    this.logger = options.logger;

    this.unsubVisibility = this.platform.onVisibilityChange((state) => {
      if (this.destroyed || state !== "visible" || !this.current) return;
      const now = this.platform.now();
      if (
        this.pendingRefreshOnVisible ||
        this.isHardExpired(this.current, now) ||
        this.isEligibleForRefresh(this.current, now)
      ) {
        this.pendingRefreshOnVisible = false;
        void this.singleFlight(() => this.refreshOrRemint("expired")).catch(
          (err) => {
            this.logger.warn("Visibility-resumed session refresh failed", {
              error: String(err),
            });
          },
        );
      }
    });
  }

  private get storageKey(): string {
    const scope = this.config.sessionKey ?? "default";
    return `chathouse:${this.service}:session:${scope}`;
  }

  getCachedSession(): ResolvedSession | null {
    return this.current;
  }

  /**
   * Resolves a valid session token, hydrating from storage, proactively refreshing when
   * inside the refresh window, or calling `getSession()` on cold start / hard expiry.
   */
  async getToken(): Promise<string> {
    const session = await this.ensureSession();
    return session.sessionToken;
  }

  async ensureSession(): Promise<ResolvedSession> {
    if (this.destroyed) {
      throw new ChatHouseError({
        code: "ABORTED",
        message: "SessionManager has been destroyed",
      });
    }

    if (!this.hydratedFromStorage && !this.current) {
      this.hydratedFromStorage = true;
      await this.tryLoadStoredSession();
    }

    const now = this.platform.now();
    if (this.current) {
      if (!this.isHardExpired(this.current, now)) {
        if (this.isEligibleForRefresh(this.current, now)) {
          return this.singleFlight(() => this.refreshOrRemint("expired"));
        }
        return this.current;
      }
      // Hard expired — clear and mint fresh
      await this.clearCurrent();
      return this.singleFlight(() => this.mintFresh("expired"));
    }

    return this.singleFlight(() => this.mintFresh("initial"));
  }

  /**
   * Handles a `401 Unauthorized` response from a service endpoint.
   * Passing `failedToken` guarantees that if another concurrent call already replaced
   * the token, we immediately return the newer token without triggering duplicate refreshes.
   */
  async recoverFromUnauthorized(failedToken?: string): Promise<string> {
    if (this.destroyed) {
      throw new ChatHouseError({
        code: "ABORTED",
        message: "SessionManager has been destroyed",
      });
    }

    if (
      failedToken &&
      this.current &&
      this.current.sessionToken !== failedToken &&
      !this.isHardExpired(this.current, this.platform.now())
    ) {
      return this.current.sessionToken;
    }

    const refreshed = await this.singleFlight(async () => {
      if (
        failedToken &&
        this.current &&
        this.current.sessionToken !== failedToken &&
        !this.isHardExpired(this.current, this.platform.now())
      ) {
        return this.current;
      }
      await this.clearCurrent();
      return this.mintFresh("unauthorized");
    });

    return refreshed.sessionToken;
  }

  /** Clears the cached session and cancels scheduled proactive refresh timers. */
  async reset(): Promise<void> {
    this.clearRefreshTimer();
    this.inflight = null;
    this.hydratedFromStorage = false;
    await this.clearCurrent();
  }

  destroy(): void {
    this.destroyed = true;
    this.pendingRefreshOnVisible = false;
    this.unsubVisibility?.();
    this.unsubVisibility = null;
    this.clearRefreshTimer();
    this.inflight = null;
    this.current = null;
  }

  private singleFlight(
    fn: () => Promise<ResolvedSession>,
  ): Promise<ResolvedSession> {
    if (this.inflight) return this.inflight;
    const promise = fn().finally(() => {
      if (this.inflight === promise) {
        this.inflight = null;
      }
    });
    this.inflight = promise;
    return promise;
  }

  private isHardExpired(session: ResolvedSession, nowMs: number): boolean {
    if (
      session.expiresAtMs !== null &&
      nowMs >= session.expiresAtMs - EXPIRY_SKEW_MS
    ) {
      return true;
    }
    if (
      session.maxExpiresAtMs !== null &&
      nowMs >= session.maxExpiresAtMs - EXPIRY_SKEW_MS
    ) {
      return true;
    }
    return false;
  }

  private effectiveRefreshAfterMs(session: ResolvedSession): number | null {
    if (session.refreshAfterMs !== null) return session.refreshAfterMs;
    // Fallback refresh window (5 minutes before expiry) if caller omitted `refreshAfter`.
    if (session.expiresAtMs !== null) {
      return session.expiresAtMs - 5 * 60_000;
    }
    return null;
  }

  private isEligibleForRefresh(
    session: ResolvedSession,
    nowMs: number,
  ): boolean {
    const refreshAfter = this.effectiveRefreshAfterMs(session);
    if (refreshAfter === null) return false;
    if (nowMs < refreshAfter) return false;
    if (
      session.maxExpiresAtMs !== null &&
      nowMs >= session.maxExpiresAtMs - EXPIRY_SKEW_MS
    ) {
      return false;
    }
    return true;
  }

  private async refreshOrRemint(
    fallbackReason: SessionMintReason,
  ): Promise<ResolvedSession> {
    const active = this.current;
    if (!active) {
      return this.mintFresh(fallbackReason);
    }

    try {
      const res = await this.platform.fetch(
        `${this.baseUrl}/v1/sessions/refresh`,
        {
          method: "POST",
          headers: {
            "X-Session-Token": active.sessionToken,
            "Content-Type": "application/json",
          },
        },
      );

      if (!res.ok) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
        const msg = await extractErrorMessage(res);
        const err = classifyHttpError(res.status, msg, retryAfterMs);
        if (err.code === "USER_SUSPENDED" || err.code === "APP_SUSPENDED") {
          await this.clearCurrent();
          this.config.onAuthFailure?.(err);
          throw err;
        }
        // If server rejected early refresh (400 "not yet eligible") while token is still valid,
        // preserve the valid token instead of needlessly tearing down the session.
        if (
          res.status === 400 &&
          !this.isHardExpired(active, this.platform.now())
        ) {
          return active;
        }
        this.logger.warn(
          "Session refresh rejected; re-minting via getSession()",
          {
            status: res.status,
            code: err.code,
          },
        );
        await this.clearCurrent();
        return this.mintFresh(fallbackReason);
      }

      const data = (await res.json()) as SessionGrant;
      const updated = normalizeGrant(data);
      await this.commitSession(updated);
      return updated;
    } catch (err) {
      if (ChatHouseError.isChatHouseError(err)) {
        if (err.code === "USER_SUSPENDED" || err.code === "APP_SUSPENDED") {
          throw err;
        }
      }
      this.logger.warn(
        "Proactive session refresh failed; falling back to getSession()",
        {
          error: String(err),
        },
      );
      await this.clearCurrent();
      return this.mintFresh(fallbackReason);
    }
  }

  private async mintFresh(reason: SessionMintReason): Promise<ResolvedSession> {
    try {
      const raw = this.config.getSession
        ? await this.config.getSession({ reason })
        : this.config.token;
      if (!raw) {
        throw new ChatHouseError({
          code: "AUTH_UNAUTHORIZED",
          message:
            "SessionConfig must provide either getSession() or a non-empty token",
        });
      }
      const resolved = normalizeGrant(raw);
      if (!resolved.sessionToken) {
        throw new ChatHouseError({
          code: "AUTH_UNAUTHORIZED",
          message: "getSession() returned an empty sessionToken",
        });
      }
      await this.commitSession(resolved);
      return resolved;
    } catch (err) {
      const normalized = ChatHouseError.isChatHouseError(err)
        ? err
        : new ChatHouseError({
            code: "AUTH_UNAUTHORIZED",
            message:
              err instanceof Error
                ? err.message
                : "Failed to acquire session token",
            cause: err,
          });
      if (
        normalized.code === "AUTH_UNAUTHORIZED" ||
        normalized.code === "USER_SUSPENDED" ||
        normalized.code === "APP_SUSPENDED" ||
        normalized.code === "AUTH_FORBIDDEN"
      ) {
        this.config.onAuthFailure?.(normalized);
      }
      throw normalized;
    }
  }

  private async commitSession(session: ResolvedSession): Promise<void> {
    this.current = session;
    try {
      await this.storage.setItem(this.storageKey, JSON.stringify(session));
    } catch (err) {
      this.logger.warn("Failed to persist session to storage", {
        error: String(err),
      });
    }
    this.scheduleProactiveRefresh(session);
    this.config.onSessionChange?.(session);
  }

  private async clearCurrent(): Promise<void> {
    this.current = null;
    this.clearRefreshTimer();
    try {
      await this.storage.removeItem(this.storageKey);
    } catch {
      // ignore storage cleanup failure
    }
    this.config.onSessionChange?.(null);
  }

  private async tryLoadStoredSession(): Promise<void> {
    try {
      const raw = await this.storage.getItem(this.storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<ResolvedSession>;
      if (
        typeof parsed.sessionToken === "string" &&
        parsed.sessionToken.length > 0
      ) {
        const candidate: ResolvedSession = {
          sessionToken: parsed.sessionToken,
          expiresAtMs:
            typeof parsed.expiresAtMs === "number" ? parsed.expiresAtMs : null,
          refreshAfterMs:
            typeof parsed.refreshAfterMs === "number"
              ? parsed.refreshAfterMs
              : null,
          maxExpiresAtMs:
            typeof parsed.maxExpiresAtMs === "number"
              ? parsed.maxExpiresAtMs
              : null,
        };
        if (!this.isHardExpired(candidate, this.platform.now())) {
          this.current = candidate;
          this.scheduleProactiveRefresh(candidate);
        }
      }
    } catch {
      // ignore corrupt persisted session
    }
  }

  private scheduleProactiveRefresh(session: ResolvedSession): void {
    this.clearRefreshTimer();
    this.pendingRefreshOnVisible = false;
    const refreshAfterMs = this.effectiveRefreshAfterMs(session);
    if (this.destroyed || refreshAfterMs === null) return;

    const now = this.platform.now();
    // Do not schedule a proactive refresh if maxExpiresAt has already elapsed.
    if (
      session.maxExpiresAtMs !== null &&
      refreshAfterMs >= session.maxExpiresAtMs
    ) {
      return;
    }

    // Small random jitter (0..5s) spreads thundering herds across simultaneous logins.
    const jitterMs = Math.floor(Math.random() * 5_000);
    const delayMs = Math.max(5_000, refreshAfterMs - now + jitterMs);
    // Clamp below 32-bit signed setTimeout limit (~24.8 days).
    const clampedDelay = Math.min(delayMs, 2_000_000_000);

    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      if (this.destroyed) return;
      // Defer refresh while tab is hidden, then resume immediately on visibilitychange -> visible.
      if (this.platform.getVisibilityState() === "hidden") {
        this.pendingRefreshOnVisible = true;
        return;
      }
      void this.singleFlight(() => this.refreshOrRemint("expired")).catch(
        (err) => {
          this.logger.warn("Scheduled proactive session refresh failed", {
            error: String(err),
          });
        },
      );
    }, clampedDelay);
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }
}

export async function extractErrorMessage(res: Response): Promise<string> {
  try {
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      const json = (await res.json()) as { message?: unknown; error?: unknown };
      if (typeof json.message === "string" && json.message.length > 0)
        return json.message;
      if (typeof json.error === "string" && json.error.length > 0)
        return json.error;
    } else {
      const text = (await res.text()).trim();
      if (text.length > 0) return text.slice(0, 300);
    }
  } catch {
    // fallback below
  }
  return res.statusText || `HTTP ${res.status}`;
}
