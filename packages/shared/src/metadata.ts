/**
 * Global declaration-merging registry for domain-specific ChatHouse metadata.
 *
 * Developers can augment this interface once in a `.d.ts` file to receive full
 * end-to-end TypeScript autocomplete across every hook and client method:
 *
 * ```ts
 * declare module "@chathouse/shared" {
 *   interface ChatHouseMetadataRegistry {
 *     ChatMessageMetadata: { orderId?: string; kind?: "offer" | "system" };
 *     ChatChannelMetadata: { ticketId?: string };
 *     ThreadCommentMetadata: { rating?: number; verifiedPurchase?: boolean };
 *   }
 * }
 * ```
 *
 * Cloud Chat metadata values are strings (`Record<string, string | undefined>`).
 * Cloud Threads metadata supports any JSON-serializable object.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ChatHouseMetadataRegistry {}

type StringMapConstraint = Record<string, string | undefined>;

type LookupChatRegistry<K extends string> =
  K extends keyof ChatHouseMetadataRegistry
    ? ChatHouseMetadataRegistry[K] extends StringMapConstraint
      ? ChatHouseMetadataRegistry[K]
      : StringMapConstraint
    : Record<string, string>;

type LookupJsonRegistry<
  K extends string,
  Fallback,
> = K extends keyof ChatHouseMetadataRegistry
  ? ChatHouseMetadataRegistry[K]
  : Fallback;

export type ChatMessageMetadata = LookupChatRegistry<"ChatMessageMetadata">;
export type ChatChannelMetadata = LookupChatRegistry<"ChatChannelMetadata">;
export type ChatUserMetadata = LookupChatRegistry<"ChatUserMetadata">;
export type ThreadMetadata = LookupJsonRegistry<
  "ThreadMetadata",
  Record<string, unknown>
>;
export type ThreadCommentMetadata = LookupJsonRegistry<
  "ThreadCommentMetadata",
  Record<string, unknown>
>;
export type ThreadUserMetadata = LookupJsonRegistry<
  "ThreadUserMetadata",
  Record<string, unknown>
>;

/**
 * Strips `undefined` and `null` entries and coerces values to strings for Cloud Chat metadata.
 * @internal
 */
export function sanitizeStringMetadata(
  meta: Record<string, unknown> | undefined | null,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!meta) return out;
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === "string" ? v : String(v);
  }
  return out;
}
