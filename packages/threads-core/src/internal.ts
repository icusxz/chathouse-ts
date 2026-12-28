/**
 * Internal cross-package utilities for `@chathouse/threads-react` and testing harnesses.
 * Not part of the public consumer API.
 * @internal
 */
export {
  THREADS_TOPICS,
  createEmptyBranch,
  getThreadsClientStore,
  makeBranchKey,
  selectEnrichedComment,
  type CommentBranchSlice,
  type RawCommentRecord,
  type ThreadsStoreState,
  type ThreadsTopicStore,
} from "./store";
