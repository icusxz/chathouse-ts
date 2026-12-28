/**
 * Internal cross-package utilities shared across `@chathouse/*` SDK packages.
 * Not part of the public consumer API.
 * @internal
 */
export { classifyProtocolError } from "./errors";

export { sanitizeStringMetadata } from "./metadata";

export {
  compareSnowflakeAsc,
  compareSnowflakeDesc,
  isValidSnowflake,
  maxSnowflake,
  parseSnowflake,
  snowflakeToTimestampMs,
} from "./snowflake";

export {
  TopicStore,
  shallowEqual,
  type EqualityFn,
  type StoreListener,
} from "./store";

export {
  createDefaultPlatformAdapter,
  createLogger,
  generateId,
} from "./platform";

export { SessionManager } from "./session";

export { HttpClient } from "./http";

export {
  BlobCache,
  executeDirectUploadBatch,
  type UploadNegotiateResponse,
} from "./uploads";
