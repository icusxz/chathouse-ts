import { describe, expect, it, vi } from "vitest";
import {
  createMemoryStorage,
  normalizeContentType,
  validateAttachmentFilename,
  validateAttachmentInputs,
} from "./index";
import { computeCrc32c, computeCrc32cBase64 } from "./crc32c";
import {
  BlobCache,
  compareSnowflakeDesc,
  createDefaultPlatformAdapter,
  createLogger,
  HttpClient,
  SessionManager,
  TopicStore,
} from "./internal";

describe("@chathouse/shared", () => {
  it("computes attachment integrity checksums accurately", () => {
    const input = new TextEncoder().encode("123456789");
    expect(computeCrc32c(input)).toBe(0xe3069283);
    expect(computeCrc32cBase64(input)).toBe("4waSgw==");
  });

  it("compares 64-bit string IDs beyond Number.MAX_SAFE_INTEGER accurately", () => {
    expect(compareSnowflakeDesc("9007199254740993", "9007199254740992")).toBe(
      -1,
    );
    expect(compareSnowflakeDesc("9007199254740992", "9007199254740993")).toBe(
      1,
    );
    expect(compareSnowflakeDesc("9007199254740993", "9007199254740993")).toBe(
      0,
    );
  });

  it("normalizes MediaRecorder MIME types by stripping parameters", () => {
    expect(normalizeContentType("audio/webm;codecs=opus")).toBe("audio/webm");
    expect(normalizeContentType("IMAGE/JPEG; charset=utf-8")).toBe(
      "image/jpeg",
    );
  });

  it("coalesces concurrent SessionManager cold boots into a single getSession() call", async () => {
    const getSession = vi.fn(async () => ({
      sessionToken: "tok_1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }));

    const manager = new SessionManager({
      service: "chat",
      baseUrl: "https://chat.test",
      config: { getSession, storage: createMemoryStorage() },
      platform: createDefaultPlatformAdapter(),
      logger: createLogger("test", "silent"),
    });

    const [a, b, c] = await Promise.all([
      manager.getToken(),
      manager.getToken(),
      manager.getToken(),
    ]);

    expect(a).toBe("tok_1");
    expect(b).toBe("tok_1");
    expect(c).toBe("tok_1");
    expect(getSession).toHaveBeenCalledTimes(1);
    manager.destroy();
  });

  it("notifies only listeners subscribed to mutated TopicStore keys", () => {
    const store = new TopicStore({ a: 1, b: 1 });
    const listenerA = vi.fn();
    const listenerB = vi.fn();

    store.subscribeTopic("a", listenerA);
    store.subscribeTopic("b", listenerB);

    store.update((prev) => ({ ...prev, a: 2 }), ["a"]);
    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(listenerB).toHaveBeenCalledTimes(0);
  });

  it("enforces UTF-8 byte filename bounds and voice/image metadata invariants", () => {
    // 90 CJK chars = 90 UTF-16 code units, 270 UTF-8 bytes -> must fail!
    expect(() => validateAttachmentFilename("あ".repeat(90))).toThrow(
      /255 UTF-8 bytes/,
    );
    expect(validateAttachmentFilename("report.pdf")).toBe("report.pdf");

    const tinyAudio = new Blob([new Uint8Array([1, 2, 3])], {
      type: "audio/webm",
    });
    expect(() =>
      validateAttachmentInputs([
        {
          file: tinyAudio,
          filename: "voice.webm",
          voiceMetadata: { durationMs: 0, waveform: [10] },
        },
      ]),
    ).toThrow(/durationMs/);
    expect(() =>
      validateAttachmentInputs([
        {
          file: tinyAudio,
          filename: "voice.webm",
          voiceMetadata: { durationMs: 1000, waveform: [101] },
        },
      ]),
    ).toThrow(/0\.\.=100/);
  });

  it("resolves cached signed URLs, serves seeded upload blobs without network, and strips auth headers on storage fetch", async () => {
    const revoked: string[] = [];
    const seenRequests: Array<{ url: string; hasSessionToken: boolean }> = [];
    let counter = 0;

    const platform = createDefaultPlatformAdapter({
      fetch: async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const headers = new Headers(init?.headers);
        seenRequests.push({
          url,
          hasSessionToken: headers.has("X-Session-Token"),
        });

        if (url.startsWith("https://chat.test/v1/files/")) {
          const key = url.slice("https://chat.test/v1/files/".length);
          return new Response(
            JSON.stringify({
              url: `https://files.cdn.test/uploads/${key}?sig=abc`,
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(new Uint8Array(40), { status: 200 });
      },
      createObjectUrl: () => `blob:mock-${++counter}`,
      revokeObjectUrl: (u) => {
        revoked.push(u);
      },
      now: () => 1_700_000_000_000 + ++counter * 100,
    });

    const session = new SessionManager({
      service: "chat",
      baseUrl: "https://chat.test",
      config: { token: "tok_secret" },
      platform,
      logger: createLogger("test", "silent"),
    });
    const http = new HttpClient({
      baseUrl: "https://chat.test",
      session,
      platform,
    });
    const cache = new BlobCache({
      http,
      platform,
      maxEntries: 10,
      maxTotalBytes: 100,
    });

    // 1. Seeded upload blob returns local blob: URL immediately with zero network requests.
    const localBlob = new Blob([new Uint8Array(20)], { type: "image/png" });
    cache.seedBlob("1/2/local", localBlob);
    const seeded = await cache.acquireUrl("1/2/local");
    expect(seeded.url).toMatch(/^blob:mock-/);
    expect(seenRequests).toHaveLength(0);
    seeded.release();

    // 2. Unseeded acquireUrl resolves a cached signed URL.
    const signed = await cache.acquireUrl("1/2/remote");
    expect(signed.url).toBe(
      "https://files.cdn.test/uploads/1/2/remote?sig=abc",
    );
    expect(cache.signedUrlCount()).toBe(1);
    expect(seenRequests).toEqual([
      { url: "https://chat.test/v1/files/1/2/remote", hasSessionToken: true },
    ]);
    // Second call hits signed URL cache directly without another API request.
    const dl = await cache.getDownloadUrl("1/2/remote");
    expect(dl.url).toBe(signed.url);
    expect(seenRequests).toHaveLength(1);
    signed.release();

    // 3. getBlob() fetches storage URL without session token and respects maxTotalBytes eviction.
    await cache.getBlob("1/2/a");
    await cache.getBlob("1/2/b");
    const storageCalls = seenRequests.filter((r) =>
      r.url.startsWith("https://files.cdn.test/"),
    );
    expect(storageCalls.length).toBe(2);
    expect(storageCalls.every((r) => r.hasSessionToken === false)).toBe(true);
    // local (20) + a (40) + b (40) = 100 bytes
    expect(cache.bytes()).toBe(100);

    // Fetching "c" (40 bytes) exceeds maxTotalBytes (100) -> evicts oldest unreferenced entries.
    await cache.getBlob("1/2/c");
    expect(cache.bytes()).toBeLessThanOrEqual(100);
    expect(revoked.length).toBeGreaterThanOrEqual(1);

    cache.clear();
    session.destroy();
  });

  it("isolates caller aborts on shared in-flight BlobCache signed URL fetches", async () => {
    let resolveFetch!: (res: Response) => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((r) => {
      markFetchStarted = r;
    });
    let innerAborted = false;

    const platform = createDefaultPlatformAdapter({
      fetch: (_input, init) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            innerAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
          resolveFetch = resolve;
          markFetchStarted();
        }),
    });

    const session = new SessionManager({
      service: "chat",
      baseUrl: "https://chat.test",
      config: { token: "tok" },
      platform,
      logger: createLogger("test", "silent"),
    });
    const http = new HttpClient({
      baseUrl: "https://chat.test",
      session,
      platform,
    });
    const cache = new BlobCache({ http, platform });

    const ctrl1 = new AbortController();
    const ctrl2 = new AbortController();

    const p1 = cache.resolveSignedUrl("1/2/shared", ctrl1.signal);
    const p2 = cache.resolveSignedUrl("1/2/shared", ctrl2.signal);

    await fetchStarted;

    // Abort caller 1 while caller 2 is still waiting -> underlying request MUST NOT abort!
    ctrl1.abort();
    await expect(p1).rejects.toMatchObject({ code: "ABORTED" });
    expect(innerAborted).toBe(false);

    resolveFetch(
      new Response(
        JSON.stringify({
          url: "https://files.cdn.test/uploads/1/2/shared?sig=1",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const res2 = await p2;
    expect(res2.url).toBe("https://files.cdn.test/uploads/1/2/shared?sig=1");

    cache.clear();
    session.destroy();
  });

  it("rekeys and evicts local preview blobs without double accounting or fetching local:* over HTTP", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    const revoked: string[] = [];
    let urlSeq = 0;

    const platform = createDefaultPlatformAdapter({
      fetch: fetchSpy as typeof fetch,
      createObjectUrl: () => `blob:mock-${++urlSeq}`,
      revokeObjectUrl: (u) => {
        revoked.push(u);
      },
    });
    const session = new SessionManager({
      service: "chat",
      baseUrl: "https://chat.test",
      config: { token: "tok" },
      platform,
      logger: createLogger("test", "silent"),
    });
    const http = new HttpClient({
      baseUrl: "https://chat.test",
      session,
      platform,
    });
    const cache = new BlobCache({ http, platform });

    const blob = new Blob(["hello image"], { type: "image/png" });
    const localUrl = cache.seedBlob("local:msg1:0", blob);
    expect(localUrl).toBe("blob:mock-1");
    expect(cache.size()).toBe(1);
    const bytesBefore = cache.bytes();

    // Active consumer holds ref while upload finishes and rekeys to server objectKey.
    const handle = await cache.acquireUrl("local:msg1:0");
    expect(handle.url).toBe("blob:mock-1");
    expect(cache.rekeyBlob("local:msg1:0", "1/10/999")).toBe(true);
    expect(cache.size()).toBe(1);
    expect(cache.bytes()).toBe(bytesBefore);

    // Server key resolves the exact same object URL with zero HTTP calls.
    const confirmed = await cache.acquireUrl("1/10/999");
    expect(confirmed.url).toBe("blob:mock-1");
    expect(fetchSpy).not.toHaveBeenCalled();

    // Evicting while refCount > 0 defers revocation until all handles release.
    cache.evict("1/10/999");
    expect(revoked).toEqual([]);
    handle.release();
    expect(revoked).toEqual([]);
    confirmed.release();
    expect(revoked).toEqual(["blob:mock-1"]);
    expect(cache.size()).toBe(0);

    // Unseeded local:* key (e.g. > 32 MiB) MUST reject without calling GET /v1/files/local:...
    await expect(cache.acquireUrl("local:huge:0")).rejects.toMatchObject({
      code: "ATTACHMENT_FAILED",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    cache.clear();
    session.destroy();
  });
});
