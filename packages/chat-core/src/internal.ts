/**
 * Internal cross-package utilities for `@chathouse/chat-react` and testing harnesses.
 * Not part of the public consumer API.
 * @internal
 */
export {
  CHAT_TOPICS,
  computeConversationDisplayTitle,
  computeLastMessageReceiptStatus,
  createEmptyTimeline,
  formatUnreadBadge,
  getChatClientStore,
  groupMessageReactions,
  selectEnrichedMessage,
  selectMessageReadBy,
  sortConversationIdsByActivity,
  type ChannelMembersSlice,
  type ChannelPresenceSlice,
  type ChannelTimelineSlice,
  type ChannelWatermarksSlice,
  type ChatStoreState,
  type ChatTopicStore,
  type RawMessageRecord,
} from "./store";
export type { InternalConversation } from "./types";
