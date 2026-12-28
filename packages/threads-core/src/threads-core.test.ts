import { describe, expect, it, vi } from "vitest";
import { createThreadsClient } from "./client";
import {
  computeVoteDeltas,
  getThreadsClientStore,
  normalizeWireAttachment,
} from "./store";
import { VoteHydrationBatcher } from "./vote-batcher";

describe("VoteHydrationBatcher", () => {
  it("coalesces concurrent schedules in 10ms window, chunks at 100 IDs, and deduplicates", async () => {
    vi.useFakeTimers();
    const fetchMyVotes = vi.fn().mockResolvedValue({ "1": 1, "105": -1 });
    const onHydrated = vi.fn();

    const batcher = new VoteHydrationBatcher({ fetchMyVotes, onHydrated }, 10);

    const first = Array.from({ length: 60 }, (_, i) => String(i + 1));
    const second = Array.from({ length: 60 }, (_, i) => String(i + 51)); // overlaps 51..60 -> 110 unique IDs
    batcher.schedule("post-1", first);
    batcher.schedule("post-1", second);

    await vi.advanceTimersByTimeAsync(15);

    expect(fetchMyVotes).toHaveBeenCalledTimes(2);
    expect(fetchMyVotes.mock.calls[0]?.[1]).toHaveLength(100);
    expect(fetchMyVotes.mock.calls[1]?.[1]).toHaveLength(10);
    expect(onHydrated).toHaveBeenCalledTimes(2);

    // Re-scheduling already hydrated IDs triggers zero network requests
    batcher.schedule("post-1", ["1", "2", "110"]);
    await vi.advanceTimersByTimeAsync(15);
    expect(fetchMyVotes).toHaveBeenCalledTimes(2);

    batcher.destroy();
    vi.useRealTimers();
  });
});

describe("Threads store helpers & coalesced optimistic voting", () => {
  it("computes exact vote deltas across all transitions", () => {
    expect(computeVoteDeltas(0, 1)).toEqual({
      upvoteDelta: 1,
      downvoteDelta: 0,
    });
    expect(computeVoteDeltas(1, -1)).toEqual({
      upvoteDelta: -1,
      downvoteDelta: 1,
    });
    expect(computeVoteDeltas(-1, 0)).toEqual({
      upvoteDelta: 0,
      downvoteDelta: -1,
    });
    expect(computeVoteDeltas(1, 1)).toEqual({
      upvoteDelta: 0,
      downvoteDelta: 0,
    });
  });

  it("normalizes attachment media metadata cleanly", () => {
    const img = normalizeWireAttachment({
      objectKey: "1/2/3",
      filename: "photo.png",
      contentType: "image/png",
      sizeBytes: 1234,
      kind: "image",
      mediaMetadata: { image: { width: 800, height: 600, blurhash: "L5H2EC" } },
    });
    expect(img.imageMetadata).toEqual({
      width: 800,
      height: 600,
      blurhash: "L5H2EC",
    });
    expect(img.kind).toBe("image");
  });

  it("coalesces rapid clicks and rolls back counts on server failure", async () => {
    let rejectFirst!: (err: Error) => void;
    let resolveStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const mockFetch = vi.fn((url: string, init?: RequestInit) => {
      if (url.includes("/votes") && init?.method === "POST") {
        return new Promise<Response>((_, reject) => {
          rejectFirst = reject;
          resolveStarted();
        });
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const client = createThreadsClient({
      baseUrl: "https://threads.example.com",
      session: { token: "tok_test" },
      options: { autoBootstrap: false, autoHydrateVotes: false },
      platform: { fetch: mockFetch as typeof fetch },
    });

    // Seed a comment in store
    getThreadsClientStore(client).update(["comment:c1"], (s) => ({
      ...s,
      commentsById: {
        c1: {
          id: "c1",
          threadId: "t1",
          parentId: null,
          depth: 0,
          authorId: "u1",
          body: "hello",
          attachments: [],
          upvotes: 10,
          downvotes: 2,
          replyCount: 0,
          isPinned: false,
          isEdited: false,
          isDeleted: false,
          metadata: {},
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      },
    }));

    const p1 = client.castVote("t1", "c1", 1);
    expect(
      getThreadsClientStore(client).getState().commentsById.c1?.upvotes,
    ).toBe(11);
    expect(getThreadsClientStore(client).getState().myVotesByCommentId.c1).toBe(
      1,
    );

    // Rapid toggle to downvote while first POST is still in-flight
    const p2 = client.castVote("t1", "c1", -1);
    expect(
      getThreadsClientStore(client).getState().commentsById.c1?.upvotes,
    ).toBe(10);
    expect(
      getThreadsClientStore(client).getState().commentsById.c1?.downvotes,
    ).toBe(3);
    expect(getThreadsClientStore(client).getState().myVotesByCommentId.c1).toBe(
      -1,
    );

    // Wait until the coalesced POST reaches fetch, then fail it -> rolls back cleanly to 10/2 and vote 0
    await fetchStarted;
    rejectFirst(new Error("offline"));
    await expect(p1).rejects.toThrow();
    await expect(p2).rejects.toThrow();

    expect(
      getThreadsClientStore(client).getState().commentsById.c1?.upvotes,
    ).toBe(10);
    expect(
      getThreadsClientStore(client).getState().commentsById.c1?.downvotes,
    ).toBe(2);
    expect(getThreadsClientStore(client).getState().myVotesByCommentId.c1).toBe(
      0,
    );

    client.destroy();
  });

  it("rejects in-flight vote promises cleanly when logout() is called mid-vote", async () => {
    let resolveVote!: (res: Response) => void;
    let markStarted!: () => void;
    const voteStarted = new Promise<void>((r) => {
      markStarted = r;
    });

    const client = createThreadsClient({
      baseUrl: "https://threads.example.com",
      session: { token: "tok_test" },
      options: { autoBootstrap: false, autoHydrateVotes: false },
      platform: {
        fetch: (url) => {
          if (String(url).includes("/votes")) {
            return new Promise<Response>((resolve) => {
              resolveVote = resolve;
              markStarted();
            });
          }
          return Promise.resolve(
            new Response(JSON.stringify({}), { status: 200 }),
          );
        },
      },
    });

    const p1 = client.castVote("t1", "c1", 1);
    await voteStarted;
    // Queue a second coalesced waiter while first request is still in flight.
    const p2 = client.castVote("t1", "c1", -1);

    await client.logout();
    await expect(p2).rejects.toMatchObject({ code: "ABORTED" });

    // Resolving the stale network response after logout rejects p1 cleanly without polluting reset state.
    resolveVote(new Response(JSON.stringify({}), { status: 200 }));
    await expect(p1).rejects.toMatchObject({ code: "ABORTED" });
    expect(
      getThreadsClientStore(client).getState().myVotesByCommentId.c1,
    ).toBeUndefined();

    client.destroy();
  });
});
