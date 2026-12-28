import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { isMimeAllowed, type AttachmentInput } from "@chathouse/shared";
import type { ChatClient } from "@chathouse/chat-core";
import { CHAT_TOPICS, getChatClientStore } from "@chathouse/chat-core/internal";
import { ChatClientContext } from "./context";

export const MAX_VOICE_WAVEFORM_BARS = 256;
export const DEFAULT_VOICE_WAVEFORM_BARS = 32;
export const DEFAULT_MAX_VOICE_DURATION_MS = 5 * 60_000;
const MIN_VOICE_DURATION_MS = 250;
const LIVE_WAVEFORM_VISIBLE_BARS = 28;

const PREFERRED_VOICE_MIME_TYPES = [
  "audio/ogg;codecs=opus",
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
] as const;

export interface NormalizedVoiceMime {
  contentType: string;
  extension: string;
}

/**
 * Strips codec parameters (e.g. `;codecs=opus`) and maps an audio MIME type
 * to a bare `audio/*` content type and file extension.
 */
export function normalizeVoiceMimeType(
  rawMime: string | undefined | null,
): NormalizedVoiceMime {
  const base = (rawMime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const contentType = base.startsWith("audio/") ? base : "audio/webm";

  switch (contentType) {
    case "audio/ogg":
      return { contentType, extension: "ogg" };
    case "audio/mp4":
    case "audio/x-m4a":
    case "audio/aac":
      return { contentType, extension: "m4a" };
    case "audio/mpeg":
      return { contentType, extension: "mp3" };
    case "audio/wav":
    case "audio/x-wav":
      return { contentType, extension: "wav" };
    default:
      return { contentType, extension: "webm" };
  }
}

/**
 * Selects the best `MediaRecorder` audio MIME type supported by the current browser
 * and (when provided) permitted by the app's `attachmentTypeAllowlist`.
 */
export function selectSupportedVoiceMimeType(
  isTypeSupported?: (mimeType: string) => boolean,
  allowlist?: readonly string[] | null,
): string {
  const checker =
    isTypeSupported ??
    (typeof MediaRecorder !== "undefined" &&
    typeof MediaRecorder.isTypeSupported === "function"
      ? (mime: string) => MediaRecorder.isTypeSupported(mime)
      : undefined);

  if (!checker) return "";

  for (const candidate of PREFERRED_VOICE_MIME_TYPES) {
    if (!checker(candidate)) continue;
    if (allowlist && allowlist.length > 0) {
      const normalized = normalizeVoiceMimeType(candidate);
      if (!isMimeAllowed(normalized.contentType, allowlist)) continue;
    }
    return candidate;
  }
  return "";
}

/**
 * Resamples raw amplitude readings into `targetBars` integer samples in `0..=100`
 * (capped at `256` bars) with peak normalization so quiet microphones stay legible.
 */
export function downsampleWaveform(
  rawSamples: readonly number[],
  targetBars = DEFAULT_VOICE_WAVEFORM_BARS,
): number[] {
  const safeBars = Math.max(
    1,
    Math.min(MAX_VOICE_WAVEFORM_BARS, Math.floor(targetBars)),
  );
  const clean = rawSamples.filter((v) => Number.isFinite(v) && v >= 0);

  if (clean.length === 0) {
    return Array.from({ length: Math.min(safeBars, 16) }, () => 14);
  }

  const bucketed: number[] = [];
  if (clean.length >= safeBars) {
    const step = clean.length / safeBars;
    for (let i = 0; i < safeBars; i++) {
      const start = Math.floor(i * step);
      const end = Math.max(start + 1, Math.floor((i + 1) * step));
      let peak = 0;
      for (let j = start; j < end && j < clean.length; j++) {
        const sample = clean[j]!;
        if (sample > peak) peak = sample;
      }
      bucketed.push(peak);
    }
  } else if (clean.length === 1) {
    for (let i = 0; i < safeBars; i++) {
      bucketed.push(clean[0]!);
    }
  } else {
    for (let i = 0; i < safeBars; i++) {
      const pos = (i / Math.max(1, safeBars - 1)) * (clean.length - 1);
      const lo = Math.floor(pos);
      const hi = Math.min(clean.length - 1, Math.ceil(pos));
      const frac = pos - lo;
      bucketed.push(clean[lo]! * (1 - frac) + clean[hi]! * frac);
    }
  }

  const peak = Math.max(...bucketed);
  const scale = peak > 0 ? Math.max(peak, peak <= 1 ? 0.2 : 20) : 1;

  return bucketed.map((val) => {
    const normalized = peak > 0 ? Math.round((val / scale) * 100) : 14;
    return Math.max(8, Math.min(100, normalized));
  });
}

/** Formats milliseconds into `m:ss` (e.g. `0:04`, `1:23`). */
export function formatVoiceDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export type VoiceRecorderStatus =
  "idle" | "requesting" | "recording" | "processing";

export interface UseVoiceRecorderOptions {
  /** Client-side gate enabling voice recording (default `true`). */
  enabled?: boolean;
  /** Maximum recording length in ms before automatically stopping (default `300_000` = 5 min). */
  maxDurationMs?: number;
  /** Target number of waveform bars embedded in `voiceMetadata` (default `32`, max `256`). */
  waveformBars?: number;
  /** Called when `stop()` finishes producing a ready-to-send `AttachmentInput`. */
  onRecorded?: (attachment: AttachmentInput) => void;
  /** Called if microphone access fails or recording cannot complete. */
  onError?: (error: Error) => void;
}

export interface UseVoiceRecorderResult {
  status: VoiceRecorderStatus;
  isRecording: boolean;
  /** True when the browser provides `MediaRecorder` + `getUserMedia`. */
  isBrowserSupported: boolean;
  /** True when enabled by the caller, supported by the browser, and permitted by app config. */
  canRecord: boolean;
  /** Elapsed recording duration in milliseconds. */
  durationMs: number;
  /** Recent live amplitude bars (`0..=100`) while recording. */
  liveWaveform: number[];
  error: string | null;
  start: () => Promise<void>;
  stop: () => Promise<AttachmentInput | null>;
  cancel: () => void;
  clearError: () => void;
}

function createVoiceFile(
  blob: Blob,
  filename: string,
  contentType: string,
): Blob {
  if (typeof File !== "undefined") {
    try {
      return new File([blob], filename, { type: contentType });
    } catch {
      // Fallback to Blob in non-standard environments
    }
  }
  return blob;
}

/**
 * Headless browser voice-note recording hook.
 *
 * Automatically negotiates browser-supported audio codecs, strips MIME codec parameters,
 * captures live + final amplitude waveforms (`0..=100`), respects the app's allowed
 * attachment MIME types, and releases microphone streams cleanly on stop/cancel/unmount.
 */
export function useVoiceRecorder(
  options?: UseVoiceRecorderOptions,
): UseVoiceRecorderResult {
  const enabled = options?.enabled ?? true;
  const maxDurationMs = options?.maxDurationMs ?? DEFAULT_MAX_VOICE_DURATION_MS;
  const waveformBars = options?.waveformBars ?? DEFAULT_VOICE_WAVEFORM_BARS;

  const onRecordedRef = useRef(options?.onRecorded);
  onRecordedRef.current = options?.onRecorded;
  const onErrorRef = useRef(options?.onError);
  onErrorRef.current = options?.onError;

  // Optionally read app config allowlist when rendered inside <ChatProvider>.
  const client = useContext(ChatClientContext);
  const allowlist = useOptionalAllowlist(client);

  const [status, setStatus] = useState<VoiceRecorderStatus>("idle");
  const [durationMs, setDurationMs] = useState(0);
  const [liveWaveform, setLiveWaveform] = useState<number[]>([]);
  const [error, setError] = useState<string | null>(null);

  const isBrowserSupported =
    typeof window !== "undefined" &&
    typeof MediaRecorder !== "undefined" &&
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia);

  const preferredMime = useMemo(
    () =>
      isBrowserSupported
        ? selectSupportedVoiceMimeType(undefined, allowlist)
        : "",
    [isBrowserSupported, allowlist],
  );

  const serverAllowed = useMemo(() => {
    if (!allowlist || allowlist.length === 0) return true;
    if (preferredMime) return true;
    const hasTypeChecker =
      typeof MediaRecorder !== "undefined" &&
      typeof MediaRecorder.isTypeSupported === "function";
    if (hasTypeChecker) return false;
    return isMimeAllowed("audio/webm", allowlist);
  }, [allowlist, preferredMime]);

  const canRecord = enabled && isBrowserSupported && serverAllowed;

  const recorderRef = useRef<MediaRecorder | null>(null);
  const requestingRef = useRef(false);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const samplesRef = useRef<number[]>([]);
  const startedAtRef = useRef(0);
  const tickTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const sampleTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const maxTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelledRef = useRef(false);
  const stopPromiseRef = useRef<{
    resolve: (att: AttachmentInput | null) => void;
  } | null>(null);

  const cleanupMedia = useCallback(() => {
    if (tickTimerRef.current !== null) {
      clearInterval(tickTimerRef.current);
      tickTimerRef.current = null;
    }
    if (sampleTimerRef.current !== null) {
      clearInterval(sampleTimerRef.current);
      sampleTimerRef.current = null;
    }
    if (maxTimerRef.current !== null) {
      clearTimeout(maxTimerRef.current);
      maxTimerRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      streamRef.current = null;
    }
    if (audioCtxRef.current) {
      try {
        void audioCtxRef.current.close();
      } catch {
        // ignore
      }
      audioCtxRef.current = null;
    }
    recorderRef.current = null;
    requestingRef.current = false;
  }, []);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {
        // ignore
      }
    }
    cleanupMedia();
    chunksRef.current = [];
    samplesRef.current = [];
    setDurationMs(0);
    setLiveWaveform([]);
    setStatus("idle");
    const pending = stopPromiseRef.current;
    stopPromiseRef.current = null;
    pending?.resolve(null);
  }, [cleanupMedia]);

  useEffect(() => {
    return () => {
      cancel();
    };
  }, [cancel]);

  const finishRecording = useCallback(
    (rawMimeType: string) => {
      const wasCancelled = cancelledRef.current;
      const elapsedMs = Math.max(0, Date.now() - startedAtRef.current);
      const chunks = chunksRef.current;
      const rawSamples = samplesRef.current;

      cleanupMedia();
      chunksRef.current = [];
      samplesRef.current = [];
      setDurationMs(0);
      setLiveWaveform([]);
      setStatus("idle");

      const pending = stopPromiseRef.current;
      stopPromiseRef.current = null;

      if (wasCancelled) {
        pending?.resolve(null);
        return;
      }

      if (chunks.length === 0 || elapsedMs < MIN_VOICE_DURATION_MS) {
        const msg = "Voice recording was too short.";
        setError(msg);
        onErrorRef.current?.(new Error(msg));
        pending?.resolve(null);
        return;
      }

      const normalized = normalizeVoiceMimeType(rawMimeType || preferredMime);
      const blob = new Blob(chunks, { type: normalized.contentType });
      if (blob.size === 0) {
        const msg = "Recorded voice note was empty.";
        setError(msg);
        onErrorRef.current?.(new Error(msg));
        pending?.resolve(null);
        return;
      }

      const filename = `voice-note-${Date.now()}.${normalized.extension}`;
      const file = createVoiceFile(blob, filename, normalized.contentType);
      const waveform = downsampleWaveform(rawSamples, waveformBars);
      const finalDurationMs = Math.max(
        MIN_VOICE_DURATION_MS,
        Math.round(elapsedMs),
      );

      const attachment: AttachmentInput = {
        file,
        filename,
        contentType: normalized.contentType,
        voiceMetadata: {
          durationMs: finalDurationMs,
          waveform,
        },
      };

      onRecordedRef.current?.(attachment);
      pending?.resolve(attachment);
    },
    [cleanupMedia, preferredMime, waveformBars],
  );

  const stop = useCallback((): Promise<AttachmentInput | null> => {
    const rec = recorderRef.current;
    if (!rec || rec.state === "inactive") {
      return Promise.resolve(null);
    }
    setStatus("processing");
    return new Promise<AttachmentInput | null>((resolve) => {
      stopPromiseRef.current = { resolve };
      try {
        rec.stop();
      } catch {
        finishRecording(rec.mimeType);
      }
    });
  }, [finishRecording]);

  const start = useCallback(async () => {
    if (!canRecord) return;
    if (requestingRef.current) return;
    if (recorderRef.current && recorderRef.current.state !== "inactive") return;

    requestingRef.current = true;
    setError(null);
    cancelledRef.current = false;
    chunksRef.current = [];
    samplesRef.current = [];
    setDurationMs(0);
    setLiveWaveform([]);
    setStatus("requesting");

    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
          },
        });
      } catch (constraintErr) {
        if (
          constraintErr instanceof DOMException &&
          (constraintErr.name === "OverconstrainedError" ||
            constraintErr.name === "ConstraintNotSatisfiedError")
        ) {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        } else {
          throw constraintErr;
        }
      }
      if (cancelledRef.current) {
        for (const track of stream.getTracks()) track.stop();
        requestingRef.current = false;
        setStatus("idle");
        return;
      }

      requestingRef.current = false;
      streamRef.current = stream;
      const mimeType = preferredMime;
      const recorderOpts: MediaRecorderOptions = {
        audioBitsPerSecond: 24_000,
        ...(mimeType ? { mimeType } : {}),
      };
      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(stream, recorderOpts);
      } catch {
        recorder = mimeType
          ? new MediaRecorder(stream, { mimeType })
          : new MediaRecorder(stream);
      }
      recorderRef.current = recorder;

      recorder.ondataavailable = (evt) => {
        if (evt.data && evt.data.size > 0) {
          chunksRef.current.push(evt.data);
        }
      };

      recorder.onstop = () => {
        finishRecording(recorder.mimeType || mimeType);
      };

      recorder.onerror = () => {
        const msg = "Voice recording failed.";
        setError(msg);
        onErrorRef.current?.(new Error(msg));
        cancel();
      };

      // Optional AudioContext amplitude sampling for live + final waveform bars.
      const AudioCtxCtor =
        typeof window !== "undefined"
          ? (window.AudioContext ??
            (window as unknown as { webkitAudioContext?: typeof AudioContext })
              .webkitAudioContext)
          : undefined;

      if (AudioCtxCtor) {
        try {
          const ctx = new AudioCtxCtor();
          audioCtxRef.current = ctx;
          const source = ctx.createMediaStreamSource(stream);
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          source.connect(analyser);
          const buf = new Uint8Array(analyser.fftSize);

          sampleTimerRef.current = setInterval(() => {
            analyser.getByteTimeDomainData(buf);
            let sumSquares = 0;
            for (let i = 0; i < buf.length; i++) {
              const norm = (buf[i]! - 128) / 128;
              sumSquares += norm * norm;
            }
            const rms = Math.sqrt(sumSquares / buf.length);
            const amplitude = Math.min(1, rms * 2.8);
            samplesRef.current.push(amplitude);
            const scaled = Math.max(
              10,
              Math.min(100, Math.round(amplitude * 100)),
            );
            setLiveWaveform((prev) => {
              const next =
                prev.length >= LIVE_WAVEFORM_VISIBLE_BARS
                  ? prev.slice(1)
                  : prev;
              return [...next, scaled];
            });
          }, 65);
        } catch {
          // Proceed cleanly without live waveform if AudioContext is restricted.
        }
      }

      startedAtRef.current = Date.now();
      recorder.start(100);
      setStatus("recording");

      tickTimerRef.current = setInterval(() => {
        setDurationMs(Date.now() - startedAtRef.current);
      }, 100);

      if (maxDurationMs > 0) {
        maxTimerRef.current = setTimeout(() => {
          void stop();
        }, maxDurationMs);
      }
    } catch (err) {
      cleanupMedia();
      setStatus("idle");
      const msg =
        err instanceof DOMException &&
        (err.name === "NotAllowedError" || err.name === "PermissionDeniedError")
          ? "Microphone permission was denied."
          : err instanceof Error
            ? err.message
            : "Could not access microphone.";
      setError(msg);
      onErrorRef.current?.(err instanceof Error ? err : new Error(msg));
    }
  }, [
    canRecord,
    preferredMime,
    finishRecording,
    cancel,
    maxDurationMs,
    stop,
    cleanupMedia,
  ]);

  const clearError = useCallback(() => setError(null), []);

  return {
    status,
    isRecording: status === "recording",
    isBrowserSupported,
    canRecord,
    durationMs,
    liveWaveform,
    error,
    start,
    stop,
    cancel,
    clearError,
  };
}

const NOOP_UNSUB = () => {};

function useOptionalAllowlist(client: ChatClient | null): string[] | null {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!client) return NOOP_UNSUB;
      return getChatClientStore(client).subscribeTopics(
        [CHAT_TOPICS.config],
        onStoreChange,
      );
    },
    [client],
  );
  const getSnapshot = useCallback(
    () =>
      client
        ? (getChatClientStore(client).getState().config
            ?.attachmentTypeAllowlist ?? null)
        : null,
    [client],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
