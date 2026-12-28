import { calculateBlobCrc32cBase64 } from "./crc32c";
import { ChatHouseError } from "./errors";
import type { HttpClient } from "./http";
import type { PlatformAdapter } from "./platform";

export type AttachmentKind = "file" | "image" | "voice";

export interface ImageMetadata {
  width: number;
  height: number;
  blurhash?: string;
}

export interface VoiceMetadata {
  durationMs: number;
  waveform?: number[];
}

export interface MessageAttachment {
  objectKey: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  kind: AttachmentKind;
  imageMetadata?: ImageMetadata;
  voiceMetadata?: VoiceMetadata;
}

export interface AttachmentInput {
  file: Blob | File;
  /** Defaults to `file.name` (when `File`) or `"attachment"`. */
  filename?: string;
  /** Bare `type/subtype` MIME (parameters like `;codecs=opus` are stripped automatically). */
  contentType?: string;
  imageMetadata?: ImageMetadata;
  voiceMetadata?: VoiceMetadata;
}

export interface AttachmentLimits {
  maxFileSizeBytes: number;
  maxAttachmentsPerItem: number;
  allowedMimeTypes?: readonly string[];
}

export interface FileLike {
  name: string;
  size: number;
  type: string;
}

export interface StagedFilesValidationResult {
  acceptedIndexes: number[];
  errors: string[];
}

/** Human-readable byte size formatter (`0 B`, `12.4 KB`, `3.2 MB`). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const k = 1024;
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.min(
    Math.floor(Math.log(bytes) / Math.log(k)),
    units.length - 1,
  );
  return `${(bytes / Math.pow(k, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/**
 * Validates candidate files immediately on pick/drop/paste against app upload limits,
 * returning indices of accepted files (up to the remaining per-item slot budget)
 * and user-facing rejection messages for skipped files.
 */
export function validateStagedFiles(
  existingCount: number,
  incomingFiles: readonly FileLike[],
  limits?: AttachmentLimits | null,
): StagedFilesValidationResult {
  const maxAttachments = limits?.maxAttachmentsPerItem ?? 10;
  const maxFileBytes = limits?.maxFileSizeBytes;
  const allowlist = limits?.allowedMimeTypes;

  const acceptedIndexes: number[] = [];
  const errors: string[] = [];

  if (maxAttachments <= 0) {
    return {
      acceptedIndexes: [],
      errors: ["Attachments are disabled for this app."],
    };
  }

  let remainingSlots = Math.max(0, maxAttachments - existingCount);
  let overflowCount = 0;

  for (let i = 0; i < incomingFiles.length; i++) {
    const file = incomingFiles[i]!;
    if (remainingSlots <= 0) {
      overflowCount += 1;
      continue;
    }
    if (file.size <= 0) {
      errors.push(`"${file.name}" is empty and cannot be uploaded.`);
      continue;
    }
    if (
      maxFileBytes !== undefined &&
      maxFileBytes > 0 &&
      file.size > maxFileBytes
    ) {
      errors.push(
        `"${file.name}" (${formatBytes(file.size)}) exceeds the ${formatBytes(maxFileBytes)} limit.`,
      );
      continue;
    }
    if (!isMimeAllowed(file.type, allowlist)) {
      errors.push(
        `"${file.name}" (${file.type || "unknown type"}) is not an allowed file type.`,
      );
      continue;
    }
    acceptedIndexes.push(i);
    remainingSlots -= 1;
  }

  if (overflowCount > 0) {
    errors.push(
      `Only ${maxAttachments} attachment${maxAttachments === 1 ? "" : "s"} allowed per message (${overflowCount} skipped).`,
    );
  }

  return { acceptedIndexes, errors };
}

/**
 * Produces a concise human-readable label for attachment-only messages, reply quotes,
 * inbox previews, and notifications (e.g. `"Photo"`, `"2 photos"`, `"Voice message"`).
 */
export function summarizeAttachments(
  attachments: readonly Pick<
    MessageAttachment,
    "kind" | "contentType" | "filename"
  >[],
): string {
  if (attachments.length === 0) return "";
  if (attachments.length === 1) {
    const first = attachments[0]!;
    if (first.kind === "voice" || first.contentType.startsWith("audio/")) {
      return "Voice message";
    }
    if (first.kind === "image" || first.contentType.startsWith("image/")) {
      return "Photo";
    }
    return first.filename || "Attachment";
  }

  const allVoice = attachments.every(
    (a) => a.kind === "voice" || a.contentType.startsWith("audio/"),
  );
  if (allVoice) return `${attachments.length} voice messages`;

  const allImages = attachments.every(
    (a) => a.kind === "image" || a.contentType.startsWith("image/"),
  );
  if (allImages) return `${attachments.length} photos`;

  return `${attachments.length} attachments`;
}

export interface UploadProgress {
  fileIndex: number;
  loadedBytes: number;
  totalBytes: number;
  /** Overall aggregate progress across the batch (`0..1`). */
  overallProgress: number;
}

export interface UploadNegotiateSlot {
  fileIndex: number;
  objectKey: string;
  uploadUrl: string;
  httpMethod: string;
  headers: Record<string, string>;
  sizeBytes: number;
  contentType: string;
  checksumAlgorithm: string;
}

export interface UploadNegotiateResponse {
  expiresAt: string;
  uploadToken: string;
  uploads: UploadNegotiateSlot[];
}

export interface CompletedUploadBatch {
  uploadToken: string;
  objectKeys: string[];
  attachments: MessageAttachment[];
  expiresAt: string;
}

export interface ResolvedSignedUrl {
  url: string;
  expiresAt: string;
}

/** Strips MIME parameters (e.g. `audio/webm;codecs=opus` -> `audio/webm`) and lowercases. */
export function normalizeContentType(raw?: string): string {
  const base =
    (raw ?? "application/octet-stream").split(";")[0]?.trim().toLowerCase() ??
    "";
  return base || "application/octet-stream";
}

export function isMimeAllowed(
  mime: string,
  allowlist?: readonly string[],
): boolean {
  if (!allowlist || allowlist.length === 0) return true;
  const normalized = normalizeContentType(mime);
  return allowlist.some((pattern) => {
    const p = pattern.trim().toLowerCase();
    if (!p || p === "*" || p === "*/*") return true;
    if (p.endsWith("/*")) {
      return normalized.startsWith(p.slice(0, -1));
    }
    return normalized === p;
  });
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const MAX_WAVEFORM_SAMPLES = 256;
const MAX_WAVEFORM_AMPLITUDE = 100;
const MAX_BLURHASH_BYTES = 128;
const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(str: string): number {
  return UTF8_ENCODER.encode(str).byteLength;
}

/**
 * Validates attachment filenames locally before uploading.
 */
export function validateAttachmentFilename(raw: string): string {
  const name = raw.trim();
  const byteLen = utf8ByteLength(name);
  if (!name || byteLen > 255) {
    throw new ChatHouseError({
      code: "VALIDATION_ERROR",
      message: "Attachment filename must be between 1 and 255 UTF-8 bytes.",
    });
  }
  if (
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    name.endsWith(".") ||
    WINDOWS_RESERVED.test(name) ||
    // Reject ASCII control chars, DEL, quotes, and URL metachars
    /[\x00-\x1f\x7f"?*<>|:]/.test(name)
  ) {
    throw new ChatHouseError({
      code: "VALIDATION_ERROR",
      message: `Attachment filename '${name}' contains disallowed characters.`,
    });
  }
  return name;
}

export function validateAttachmentInputs(
  inputs: readonly AttachmentInput[],
  limits?: AttachmentLimits,
): void {
  if (inputs.length === 0) return;

  if (limits && inputs.length > limits.maxAttachmentsPerItem) {
    throw new ChatHouseError({
      code: "VALIDATION_ERROR",
      message: `Cannot attach more than ${limits.maxAttachmentsPerItem} file(s) at once.`,
    });
  }

  for (const item of inputs) {
    const filename =
      item.filename ??
      (typeof File !== "undefined" && item.file instanceof File
        ? item.file.name
        : "attachment");
    validateAttachmentFilename(filename);

    if (item.file.size <= 0) {
      throw new ChatHouseError({
        code: "VALIDATION_ERROR",
        message: `Attachment '${filename}' cannot be empty.`,
      });
    }
    if (limits && item.file.size > limits.maxFileSizeBytes) {
      throw new ChatHouseError({
        code: "VALIDATION_ERROR",
        message: `Attachment '${filename}' exceeds maximum size of ${limits.maxFileSizeBytes} bytes.`,
      });
    }
    const contentType = normalizeContentType(
      item.contentType ?? item.file.type,
    );
    if (limits && !isMimeAllowed(contentType, limits.allowedMimeTypes)) {
      throw new ChatHouseError({
        code: "VALIDATION_ERROR",
        message: `Attachment type '${contentType}' is not allowed by this app.`,
      });
    }
    if (item.imageMetadata && item.voiceMetadata) {
      throw new ChatHouseError({
        code: "VALIDATION_ERROR",
        message:
          "Attachment cannot specify both imageMetadata and voiceMetadata.",
      });
    }
    if (item.voiceMetadata) {
      if (!contentType.startsWith("audio/")) {
        throw new ChatHouseError({
          code: "VALIDATION_ERROR",
          message: `Attachment '${filename}' voiceMetadata requires an audio/* MIME type (got '${contentType}').`,
        });
      }
      if (
        !Number.isFinite(item.voiceMetadata.durationMs) ||
        item.voiceMetadata.durationMs <= 0
      ) {
        throw new ChatHouseError({
          code: "VALIDATION_ERROR",
          message: `Attachment '${filename}' voice durationMs must be greater than 0.`,
        });
      }
      if (item.voiceMetadata.waveform) {
        if (item.voiceMetadata.waveform.length > MAX_WAVEFORM_SAMPLES) {
          throw new ChatHouseError({
            code: "VALIDATION_ERROR",
            message: `Attachment '${filename}' waveform cannot exceed ${MAX_WAVEFORM_SAMPLES} samples.`,
          });
        }
        for (const amp of item.voiceMetadata.waveform) {
          if (
            !Number.isInteger(amp) ||
            amp < 0 ||
            amp > MAX_WAVEFORM_AMPLITUDE
          ) {
            throw new ChatHouseError({
              code: "VALIDATION_ERROR",
              message: `Attachment '${filename}' waveform amplitudes must be integers in 0..=${MAX_WAVEFORM_AMPLITUDE}.`,
            });
          }
        }
      }
    }
    if (item.imageMetadata) {
      if (!contentType.startsWith("image/")) {
        throw new ChatHouseError({
          code: "VALIDATION_ERROR",
          message: `Attachment '${filename}' imageMetadata requires an image/* MIME type (got '${contentType}').`,
        });
      }
      if (
        !Number.isFinite(item.imageMetadata.width) ||
        !Number.isFinite(item.imageMetadata.height) ||
        item.imageMetadata.width <= 0 ||
        item.imageMetadata.height <= 0
      ) {
        throw new ChatHouseError({
          code: "VALIDATION_ERROR",
          message: `Attachment '${filename}' image width and height must be greater than 0.`,
        });
      }
      if (item.imageMetadata.blurhash !== undefined) {
        const trimmed = item.imageMetadata.blurhash.trim();
        const bhBytes = utf8ByteLength(trimmed);
        if (
          bhBytes === 0 ||
          bhBytes > MAX_BLURHASH_BYTES ||
          /[\x00-\x1f\x7f]/.test(trimmed)
        ) {
          throw new ChatHouseError({
            code: "VALIDATION_ERROR",
            message: `Attachment '${filename}' blurhash must be 1..=${MAX_BLURHASH_BYTES} UTF-8 bytes without control characters.`,
          });
        }
      }
    }
  }
}

async function detectImageDimensions(
  blob: Blob,
): Promise<{ width: number; height: number } | null> {
  if (typeof globalThis.createImageBitmap !== "function") return null;
  try {
    const bitmap = await globalThis.createImageBitmap(blob);
    const dims = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return dims.width > 0 && dims.height > 0 ? dims : null;
  } catch {
    return null;
  }
}

async function putBlobToSignedUrl(
  slot: UploadNegotiateSlot,
  blob: Blob,
  platform: PlatformAdapter,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  // Prefer XMLHttpRequest in browser environments for real byte-level upload progress.
  if (onProgress && typeof XMLHttpRequest !== "undefined") {
    return new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const abortHandler = () => {
        xhr.abort();
        reject(
          new ChatHouseError({ code: "ABORTED", message: "Upload aborted" }),
        );
      };
      if (signal) {
        if (signal.aborted) {
          reject(
            new ChatHouseError({ code: "ABORTED", message: "Upload aborted" }),
          );
          return;
        }
        signal.addEventListener("abort", abortHandler, { once: true });
      }
      xhr.upload.onprogress = (evt) => {
        const total =
          evt.lengthComputable && evt.total > 0 ? evt.total : blob.size;
        onProgress(evt.loaded, total);
      };
      xhr.onload = () => {
        signal?.removeEventListener("abort", abortHandler);
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress(blob.size, blob.size);
          resolve();
        } else {
          reject(
            new ChatHouseError({
              code: "ATTACHMENT_FAILED",
              message: `Attachment upload failed with HTTP ${xhr.status}`,
              httpStatus: xhr.status,
              retryable: xhr.status >= 500 || xhr.status === 429,
            }),
          );
        }
      };
      xhr.onerror = () => {
        signal?.removeEventListener("abort", abortHandler);
        reject(
          new ChatHouseError({
            code: "NETWORK_ERROR",
            message: "Attachment upload network error",
          }),
        );
      };
      xhr.open(slot.httpMethod || "PUT", slot.uploadUrl, true);
      for (const [k, v] of Object.entries(slot.headers)) {
        xhr.setRequestHeader(k, v);
      }
      xhr.send(blob);
    });
  }

  const res = await platform.fetch(slot.uploadUrl, {
    method: slot.httpMethod || "PUT",
    headers: slot.headers,
    body: blob,
    signal,
  });
  if (!res.ok) {
    throw new ChatHouseError({
      code: "ATTACHMENT_FAILED",
      message: `Attachment upload failed with HTTP ${res.status}`,
      httpStatus: res.status,
      retryable: res.status >= 500 || res.status === 429,
    });
  }
  onProgress?.(blob.size, blob.size);
}

/**
 * Shared signed upload pipeline used by Cloud Chat and Cloud Threads.
 * @internal
 */
export async function executeDirectUploadBatch(options: {
  inputs: readonly AttachmentInput[];
  limits?: AttachmentLimits;
  negotiate: (
    proposals: Array<{
      filename: string;
      contentType: string;
      sizeBytes: number;
      crc32c: string;
      imageMetadata?: ImageMetadata;
      voiceMetadata?: VoiceMetadata;
    }>,
  ) => Promise<UploadNegotiateResponse>;
  platform: PlatformAdapter;
  onProgress?: (progress: UploadProgress) => void;
  onBlobUploaded?: (objectKey: string, blob: Blob, fileIndex: number) => void;
  signal?: AbortSignal;
}): Promise<CompletedUploadBatch> {
  const {
    inputs,
    limits,
    negotiate,
    platform,
    onProgress,
    onBlobUploaded,
    signal,
  } = options;
  validateAttachmentInputs(inputs, limits);

  const prepared = await Promise.all(
    inputs.map(async (item) => {
      const filename = validateAttachmentFilename(
        item.filename ??
          (typeof File !== "undefined" && item.file instanceof File
            ? item.file.name
            : "attachment"),
      );
      const contentType = normalizeContentType(
        item.contentType ?? item.file.type,
      );
      const crc32c = await calculateBlobCrc32cBase64(item.file);

      let imageMetadata = item.imageMetadata;
      if (
        !imageMetadata &&
        !item.voiceMetadata &&
        contentType.startsWith("image/")
      ) {
        const dims = await detectImageDimensions(item.file);
        if (dims) {
          imageMetadata = dims;
        }
      }

      const kind: AttachmentKind = imageMetadata
        ? "image"
        : item.voiceMetadata
          ? "voice"
          : "file";

      return {
        file: item.file,
        filename,
        contentType,
        sizeBytes: item.file.size,
        crc32c,
        kind,
        imageMetadata,
        voiceMetadata: item.voiceMetadata,
      };
    }),
  );

  if (signal?.aborted) {
    throw new ChatHouseError({ code: "ABORTED", message: "Upload aborted" });
  }

  const negotiated = await negotiate(
    prepared.map((p) => ({
      filename: p.filename,
      contentType: p.contentType,
      sizeBytes: p.sizeBytes,
      crc32c: p.crc32c,
      ...(p.imageMetadata ? { imageMetadata: p.imageMetadata } : {}),
      ...(p.voiceMetadata ? { voiceMetadata: p.voiceMetadata } : {}),
    })),
  );

  const totalBatchBytes =
    prepared.reduce((acc, p) => acc + p.sizeBytes, 0) || 1;
  const perFileLoaded = new Array<number>(prepared.length).fill(0);

  await Promise.all(
    negotiated.uploads.map(async (slot) => {
      const item = prepared[slot.fileIndex];
      if (!item) return;
      await putBlobToSignedUrl(
        slot,
        item.file,
        platform,
        onProgress
          ? (loaded, total) => {
              perFileLoaded[slot.fileIndex] = loaded;
              const sum = perFileLoaded.reduce((a, b) => a + b, 0);
              onProgress({
                fileIndex: slot.fileIndex,
                loadedBytes: loaded,
                totalBytes: total,
                overallProgress: Math.min(1, sum / totalBatchBytes),
              });
            }
          : undefined,
        signal,
      );
    }),
  );

  const sortedSlots = [...negotiated.uploads].sort(
    (a, b) => a.fileIndex - b.fileIndex,
  );
  const objectKeys: string[] = [];
  const attachments: MessageAttachment[] = [];

  for (const slot of sortedSlots) {
    const item = prepared[slot.fileIndex];
    if (!item) continue;
    objectKeys.push(slot.objectKey);
    onBlobUploaded?.(slot.objectKey, item.file, slot.fileIndex);
    attachments.push({
      objectKey: slot.objectKey,
      filename: item.filename,
      contentType: item.contentType,
      sizeBytes: item.sizeBytes,
      kind: item.kind,
      imageMetadata: item.imageMetadata,
      voiceMetadata: item.voiceMetadata,
    });
  }

  return {
    uploadToken: negotiated.uploadToken,
    objectKeys,
    attachments,
    expiresAt: negotiated.expiresAt,
  };
}

interface CachedBlobEntry {
  objectKey: string;
  blob: Blob;
  sizeBytes: number;
  url: string;
  refCount: number;
  lastUsedAt: number;
  evictOnRelease?: boolean;
}

interface CachedSignedUrlEntry {
  url: string;
  expiresAt: string;
  expiresAtMs: number;
  lastUsedAt: number;
}

interface RefCountedInflight<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
}

const DEFAULT_MAX_BLOB_ENTRIES = 128;
const DEFAULT_MAX_BLOB_BYTES = 64 * 1024 * 1024; // 64 MiB
const DEFAULT_MAX_SIGNED_URLS = 512;
const SIGNED_URL_REFRESH_MARGIN_MS = 60_000;

/**
 * Internal cache for resolved attachment URLs and locally uploaded files.
 * @internal
 */
export class BlobCache {
  private readonly http: HttpClient;
  private readonly platform: PlatformAdapter;
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly entries = new Map<string, CachedBlobEntry>();
  private readonly signedUrls = new Map<string, CachedSignedUrlEntry>();
  private readonly inflightUrls = new Map<
    string,
    RefCountedInflight<CachedSignedUrlEntry>
  >();
  private readonly inflightBlobs = new Map<
    string,
    RefCountedInflight<CachedBlobEntry>
  >();
  private totalBytes = 0;

  constructor(options: {
    http: HttpClient;
    platform: PlatformAdapter;
    maxEntries?: number;
    maxTotalBytes?: number;
  }) {
    this.http = options.http;
    this.platform = options.platform;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_BLOB_ENTRIES;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_BLOB_BYTES;
  }

  /**
   * Caches a locally uploaded `Blob` so newly sent attachments render immediately
   * without an extra network round-trip.
   */
  seedBlob(objectKey: string, blob: Blob): string | null {
    const existing = this.entries.get(objectKey);
    if (existing) {
      existing.lastUsedAt = this.platform.now();
      return existing.url;
    }
    const sizeBytes = blob.size || 0;
    if (sizeBytes > this.maxTotalBytes / 2) {
      return null;
    }
    const url = this.platform.createObjectUrl(blob);
    const entry: CachedBlobEntry = {
      objectKey,
      blob,
      sizeBytes,
      url,
      refCount: 0,
      lastUsedAt: this.platform.now(),
    };
    this.entries.set(objectKey, entry);
    this.totalBytes += sizeBytes;
    this.evictIfNeeded();
    return url;
  }

  /**
   * Moves an existing cached blob entry (and its live object URL) from `oldKey` to `newKey`
   * without creating a duplicate copy or revoking an actively rendered preview URL.
   * Returns `true` if `oldKey` existed and was rekeyed (or merged into `newKey`).
   */
  rekeyBlob(oldKey: string, newKey: string): boolean {
    if (oldKey === newKey) return this.entries.has(newKey);
    const oldEntry = this.entries.get(oldKey);
    if (!oldEntry) return false;

    const existingNew = this.entries.get(newKey);
    if (existingNew) {
      existingNew.lastUsedAt = this.platform.now();
      this.evict(oldKey);
      return true;
    }

    this.entries.delete(oldKey);
    oldEntry.objectKey = newKey;
    oldEntry.lastUsedAt = this.platform.now();
    this.entries.set(newKey, oldEntry);
    return true;
  }

  /**
   * Evicts a cached blob entry (and any cached signed URL) for `objectKey`.
   * If a component currently holds a reference (`refCount > 0`), defers revocation until release.
   */
  evict(objectKey: string): void {
    this.signedUrls.delete(objectKey);
    const entry = this.entries.get(objectKey);
    if (!entry) return;
    if (entry.refCount > 0) {
      entry.evictOnRelease = true;
      return;
    }
    this.removeEntry(objectKey);
  }

  /**
   * Resolves a fresh, cached signed attachment URL for `objectKey`.
   */
  async resolveSignedUrl(
    objectKey: string,
    signal?: AbortSignal,
  ): Promise<ResolvedSignedUrl> {
    const entry = await this.getOrFetchSignedUrl(objectKey, signal);
    return { url: entry.url, expiresAt: entry.expiresAt };
  }

  /**
   * Acquires a displayable URL for `objectKey` (a local object URL if just uploaded,
   * otherwise a cached signed URL). Call `release()` on component unmount.
   */
  async acquireUrl(
    objectKey: string,
    signal?: AbortSignal,
  ): Promise<{ url: string; blob?: Blob; release: () => void }> {
    const seeded = this.entries.get(objectKey);
    if (seeded) {
      seeded.refCount += 1;
      seeded.lastUsedAt = this.platform.now();
      let released = false;
      return {
        url: seeded.url,
        blob: seeded.blob,
        release: () => {
          if (released) return;
          released = true;
          seeded.refCount = Math.max(0, seeded.refCount - 1);
          if (
            seeded.refCount === 0 &&
            (seeded.evictOnRelease || seeded.sizeBytes > this.maxTotalBytes / 2)
          ) {
            this.removeEntry(seeded.objectKey);
            return;
          }
          this.evictIfNeeded();
        },
      };
    }

    const signed = await this.getOrFetchSignedUrl(objectKey, signal);
    return {
      url: signed.url,
      release: () => {},
    };
  }

  /**
   * Resolves a direct streaming download URL for an attachment.
   */
  async getDownloadUrl(
    objectKey: string,
    signal?: AbortSignal,
  ): Promise<ResolvedSignedUrl> {
    return this.resolveSignedUrl(objectKey, signal);
  }

  /**
   * Downloads and caches the raw `Blob` bytes for `objectKey` without sending session
   * credentials to storage origins.
   */
  async getBlob(objectKey: string, signal?: AbortSignal): Promise<Blob> {
    const entry = await this.getOrFetchBlob(objectKey, signal);
    entry.lastUsedAt = this.platform.now();
    return entry.blob;
  }

  clear(): void {
    for (const slot of this.inflightUrls.values()) {
      slot.controller.abort();
    }
    for (const slot of this.inflightBlobs.values()) {
      slot.controller.abort();
    }
    for (const entry of this.entries.values()) {
      try {
        this.platform.revokeObjectUrl(entry.url);
      } catch {
        // ignore
      }
    }
    this.entries.clear();
    this.signedUrls.clear();
    this.inflightUrls.clear();
    this.inflightBlobs.clear();
    this.totalBytes = 0;
  }

  size(): number {
    return this.entries.size;
  }

  signedUrlCount(): number {
    return this.signedUrls.size;
  }

  bytes(): number {
    return this.totalBytes;
  }

  private awaitWithRefCountedAbort<T>(
    map: Map<string, RefCountedInflight<T>>,
    key: string,
    start: (signal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    if (callerSignal?.aborted) {
      return Promise.reject(
        new ChatHouseError({ code: "ABORTED", message: "Request aborted" }),
      );
    }

    let slot = map.get(key);
    if (!slot) {
      const controller = new AbortController();
      const promise = start(controller.signal).finally(() => {
        if (map.get(key)?.controller === controller) {
          map.delete(key);
        }
      });
      slot = { promise, controller, waiters: 0 };
      map.set(key, slot);
    }

    slot.waiters += 1;
    const activeSlot = slot;

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        activeSlot.waiters = Math.max(0, activeSlot.waiters - 1);
        if (activeSlot.waiters === 0) {
          activeSlot.controller.abort();
        }
        reject(
          new ChatHouseError({ code: "ABORTED", message: "Request aborted" }),
        );
      };

      if (callerSignal) {
        callerSignal.addEventListener("abort", onAbort, { once: true });
      }

      activeSlot.promise.then(
        (val) => {
          if (settled) return;
          settled = true;
          callerSignal?.removeEventListener("abort", onAbort);
          activeSlot.waiters = Math.max(0, activeSlot.waiters - 1);
          resolve(val);
        },
        (err) => {
          if (settled) return;
          settled = true;
          callerSignal?.removeEventListener("abort", onAbort);
          activeSlot.waiters = Math.max(0, activeSlot.waiters - 1);
          reject(err);
        },
      );
    });
  }

  private async getOrFetchSignedUrl(
    objectKey: string,
    signal?: AbortSignal,
  ): Promise<CachedSignedUrlEntry> {
    if (objectKey.startsWith("local:")) {
      throw new ChatHouseError({
        code: "ATTACHMENT_FAILED",
        message: "Local attachment preview is not cached for direct display.",
        retryable: false,
      });
    }
    const now = this.platform.now();
    const existing = this.signedUrls.get(objectKey);
    if (existing && existing.expiresAtMs > now + SIGNED_URL_REFRESH_MARGIN_MS) {
      existing.lastUsedAt = now;
      return existing;
    }

    const encodedPath = objectKey
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");

    return this.awaitWithRefCountedAbort(
      this.inflightUrls,
      objectKey,
      async (innerSignal) => {
        const resp = await this.http.get<ResolvedSignedUrl>(
          `/v1/files/${encodedPath}`,
          {
            signal: innerSignal,
          },
        );
        const parsedExp = Date.parse(resp.expiresAt);
        const entry: CachedSignedUrlEntry = {
          url: resp.url,
          expiresAt: resp.expiresAt,
          expiresAtMs: Number.isNaN(parsedExp)
            ? this.platform.now() + 3_300_000
            : parsedExp,
          lastUsedAt: this.platform.now(),
        };
        this.signedUrls.set(objectKey, entry);
        this.evictSignedUrlsIfNeeded();
        return entry;
      },
      signal,
    );
  }

  private async getOrFetchBlob(
    objectKey: string,
    signal?: AbortSignal,
  ): Promise<CachedBlobEntry> {
    const existing = this.entries.get(objectKey);
    if (existing) {
      return existing;
    }

    return this.awaitWithRefCountedAbort(
      this.inflightBlobs,
      objectKey,
      async (innerSignal) => {
        const signed = await this.getOrFetchSignedUrl(objectKey, innerSignal);
        // Fetch from signed storage URL without sending session credentials.
        const res = await this.platform.fetch(signed.url, {
          method: "GET",
          signal: innerSignal,
        });
        if (!res.ok) {
          throw new ChatHouseError({
            code: "ATTACHMENT_FAILED",
            message: `Failed to load attachment (HTTP ${res.status})`,
            httpStatus: res.status,
            retryable: res.status >= 500 || res.status === 429,
          });
        }
        const blob = await res.blob();
        const url = this.platform.createObjectUrl(blob);
        const sizeBytes = blob.size || 0;
        const entry: CachedBlobEntry = {
          objectKey,
          blob,
          sizeBytes,
          url,
          refCount: 0,
          lastUsedAt: this.platform.now(),
        };
        this.entries.set(objectKey, entry);
        this.totalBytes += sizeBytes;
        this.evictIfNeeded();
        return entry;
      },
      signal,
    );
  }

  private removeEntry(objectKey: string): void {
    const entry = this.entries.get(objectKey);
    if (!entry) return;
    this.entries.delete(objectKey);
    this.totalBytes = Math.max(0, this.totalBytes - entry.sizeBytes);
    try {
      this.platform.revokeObjectUrl(entry.url);
    } catch {
      // ignore
    }
  }

  private evictIfNeeded(): void {
    if (
      this.entries.size <= this.maxEntries &&
      this.totalBytes <= this.maxTotalBytes
    ) {
      return;
    }
    const evictable = Array.from(this.entries.values())
      .filter((e) => e.refCount === 0)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);

    for (const entry of evictable) {
      if (
        this.entries.size <= this.maxEntries &&
        this.totalBytes <= this.maxTotalBytes
      ) {
        break;
      }
      this.removeEntry(entry.objectKey);
    }
  }

  private evictSignedUrlsIfNeeded(): void {
    if (this.signedUrls.size <= DEFAULT_MAX_SIGNED_URLS) return;
    const sorted = Array.from(this.signedUrls.entries()).sort(
      (a, b) => a[1].lastUsedAt - b[1].lastUsedAt,
    );
    const excess = this.signedUrls.size - DEFAULT_MAX_SIGNED_URLS;
    for (let i = 0; i < excess; i++) {
      const key = sorted[i]?.[0];
      if (key) this.signedUrls.delete(key);
    }
  }
}
