import { ChatHouseError, classifyHttpError, parseRetryAfterMs } from "./errors";
import type { PlatformAdapter } from "./platform";
import { extractErrorMessage, type SessionManager } from "./session";

export interface HttpRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Expect empty 204 No Content response. */
  expectEmpty?: boolean;
}

/**
 * Authenticated HTTP client bound to a [`SessionManager`].
 * Automatically attaches `X-Session-Token`, handles single-flight `401` recovery + 1 retry,
 * and translates HTTP errors into structured [`ChatHouseError`] instances.
 */
export class HttpClient {
  private readonly baseUrl: string;
  private readonly session: SessionManager;
  private readonly platform: PlatformAdapter;

  constructor(options: {
    baseUrl: string;
    session: SessionManager;
    platform: PlatformAdapter;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.session = options.session;
    this.platform = options.platform;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  async request<T>(path: string, options: HttpRequestOptions = {}): Promise<T> {
    const token = await this.session.getToken();
    return this.executeWithToken<T>(path, options, token, false);
  }

  get<T>(
    path: string,
    options?: Omit<HttpRequestOptions, "method" | "body">,
  ): Promise<T> {
    return this.request<T>(path, { ...options, method: "GET" });
  }

  post<T>(
    path: string,
    body?: unknown,
    options?: Omit<HttpRequestOptions, "method" | "body">,
  ): Promise<T> {
    return this.request<T>(path, { ...options, method: "POST", body });
  }

  put<T>(
    path: string,
    body?: unknown,
    options?: Omit<HttpRequestOptions, "method" | "body">,
  ): Promise<T> {
    return this.request<T>(path, { ...options, method: "PUT", body });
  }

  patch<T>(
    path: string,
    body?: unknown,
    options?: Omit<HttpRequestOptions, "method" | "body">,
  ): Promise<T> {
    return this.request<T>(path, { ...options, method: "PATCH", body });
  }

  delete<T = void>(
    path: string,
    body?: unknown,
    options?: Omit<HttpRequestOptions, "method" | "body">,
  ): Promise<T> {
    return this.request<T>(path, { ...options, method: "DELETE", body });
  }

  async requestRaw(
    path: string,
    options: Omit<HttpRequestOptions, "expectEmpty"> = {},
  ): Promise<Response> {
    const token = await this.session.getToken();
    return this.fetchOnce(path, options, token, false);
  }

  private async executeWithToken<T>(
    path: string,
    options: HttpRequestOptions,
    token: string,
    isRetry: boolean,
  ): Promise<T> {
    const res = await this.fetchOnce(path, options, token, isRetry);

    if (options.expectEmpty || res.status === 204) {
      return undefined as T;
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) {
      return (await res.text()) as unknown as T;
    }
    return (await res.json()) as T;
  }

  private async fetchOnce(
    path: string,
    options: HttpRequestOptions,
    token: string,
    isRetry: boolean,
  ): Promise<Response> {
    let url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    if (options.query) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined) params.set(k, String(v));
      }
      const qs = params.toString();
      if (qs) {
        url += url.includes("?") ? `&${qs}` : `?${qs}`;
      }
    }
    const headers: Record<string, string> = {
      "X-Session-Token": token,
      ...options.headers,
    };

    let serializedBody: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
      serializedBody = JSON.stringify(options.body);
    }

    let res: Response;
    try {
      res = await this.platform.fetch(url, {
        method: options.method ?? "GET",
        headers,
        body: serializedBody,
        signal: options.signal,
      });
    } catch (err) {
      if (options.signal?.aborted) {
        throw new ChatHouseError({
          code: "ABORTED",
          message: "Request aborted",
          cause: err,
        });
      }
      throw new ChatHouseError({
        code: "NETWORK_ERROR",
        message: err instanceof Error ? err.message : "Network request failed",
        cause: err,
      });
    }

    if (res.status === 401 && !isRetry) {
      const freshToken = await this.session.recoverFromUnauthorized(token);
      return this.fetchOnce(path, options, freshToken, true);
    }

    if (!res.ok) {
      const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
      const msg = await extractErrorMessage(res);
      throw classifyHttpError(res.status, msg, retryAfterMs);
    }

    return res;
  }
}
