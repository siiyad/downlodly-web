import type { FFmpeg } from "@ffmpeg/ffmpeg";

export type LocalFileKind = "image" | "video" | "audio" | "unsupported";
export type LocalMediaOutputMode = "video" | "audio";
export type LocalVideoPreset = "remux" | "compress" | "compact";
export type LocalAudioOutputFormat = "mp3" | "wav" | "m4a";
export type LocalAudioBitrate = "320k" | "192k" | "128k";

export interface LocalMediaMeta {
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
}

export interface LocalMediaConvertOptions {
  file: File;
  kind: "video" | "audio";
  mode: LocalMediaOutputMode;
  videoPreset: LocalVideoPreset;
  audioFormat: LocalAudioOutputFormat;
  audioBitrate: LocalAudioBitrate;
  startSec: number | null;
  endSec: number | null;
  durationSeconds: number | null;
  signal?: AbortSignal;
  onStage?: (stage: string) => void;
  onProgress?: (percent: number) => void;
}

export interface LocalMediaConvertResult {
  blob: Blob;
  sizeBytes: number;
  mimeType: string;
  ext: string;
  filename: string;
}

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "bmp",
  "avif",
  "svg",
  "ico",
]);

const VIDEO_EXTENSIONS = new Set([
  "mp4",
  "mov",
  "mkv",
  "webm",
  "avi",
  "m4v",
  "flv",
  "wmv",
  "ts",
  "mts",
  "m2ts",
  "3gp",
  "ogv",
]);

const AUDIO_EXTENSIONS = new Set([
  "mp3",
  "wav",
  "m4a",
  "aac",
  "ogg",
  "opus",
  "flac",
  "wma",
  "weba",
]);

function getExtension(filename: string): string {
  const parts = filename.toLowerCase().split(".");
  return parts.length > 1 ? parts[parts.length - 1] : "";
}

function stripExtension(filename: string): string {
  const idx = filename.lastIndexOf(".");
  if (idx <= 0) return filename || "media";
  return filename.slice(0, idx);
}

export function detectLocalFileKind(file: File): LocalFileKind {
  const mime = file.type.toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";

  const ext = getExtension(file.name);
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (VIDEO_EXTENSIONS.has(ext)) return "video";
  if (AUDIO_EXTENSIONS.has(ext)) return "audio";
  return "unsupported";
}

export function parseTimestampToSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const val = Number(trimmed);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  const parts = trimmed.split(":");
  if (parts.length < 2 || parts.length > 3) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) {
    const [m, s] = nums;
    if (s >= 60) return null;
    return m * 60 + s;
  }
  const [h, m, s] = nums;
  if (m >= 60 || s >= 60) return null;
  return h * 3600 + m * 60 + s;
}

export function validateTrimRange(
  startRaw: string,
  endRaw: string,
  durationSeconds: number | null,
): {
  valid: boolean;
  startSec: number | null;
  endSec: number | null;
  error?: string;
} {
  const startTrimmed = startRaw.trim();
  const endTrimmed = endRaw.trim();

  const startSec = startTrimmed ? parseTimestampToSeconds(startTrimmed) : null;
  if (startTrimmed && startSec === null) {
    return {
      valid: false,
      startSec: null,
      endSec: null,
      error: "Enter start time as SS, MM:SS, or HH:MM:SS.",
    };
  }

  const endSec = endTrimmed ? parseTimestampToSeconds(endTrimmed) : null;
  if (endTrimmed && endSec === null) {
    return {
      valid: false,
      startSec: null,
      endSec: null,
      error: "Enter end time as SS, MM:SS, or HH:MM:SS.",
    };
  }

  if (startSec !== null && endSec !== null && endSec <= startSec) {
    return {
      valid: false,
      startSec,
      endSec,
      error: "End time must be after start time.",
    };
  }

  if (
    durationSeconds !== null &&
    durationSeconds > 0 &&
    startSec !== null &&
    startSec >= durationSeconds
  ) {
    return {
      valid: false,
      startSec,
      endSec,
      error: "Start time exceeds the media duration.",
    };
  }

  return { valid: true, startSec, endSec };
}

export async function inspectLocalMediaMeta(
  file: File,
  kind: "video" | "audio",
): Promise<LocalMediaMeta> {
  if (typeof document === "undefined") {
    return { durationSeconds: null, width: null, height: null };
  }

  const objectUrl = URL.createObjectURL(file);
  return await new Promise<LocalMediaMeta>((resolve) => {
    const el = document.createElement(kind === "video" ? "video" : "audio");
    el.preload = "metadata";
    let settled = false;

    const finish = (meta: LocalMediaMeta) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      el.removeAttribute("src");
      el.load();
      URL.revokeObjectURL(objectUrl);
      resolve(meta);
    };

    const timer = window.setTimeout(() => {
      finish({ durationSeconds: null, width: null, height: null });
    }, 3000);

    el.onloadedmetadata = () => {
      const duration =
        Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null;
      const width =
        kind === "video" && "videoWidth" in el && el.videoWidth > 0
          ? el.videoWidth
          : null;
      const height =
        kind === "video" && "videoHeight" in el && el.videoHeight > 0
          ? el.videoHeight
          : null;
      finish({ durationSeconds: duration, width, height });
    };

    el.onerror = () => {
      finish({ durationSeconds: null, width: null, height: null });
    };

    el.src = objectUrl;
  });
}

let engineInstance: FFmpeg | null = null;
let engineLoadPromise: Promise<FFmpeg> | null = null;

export function resetLocalMediaEngine(): void {
  if (engineInstance) {
    try {
      engineInstance.terminate();
    } catch {
      // Worker may already be terminated
    }
    engineInstance = null;
  }
  engineLoadPromise = null;
}

export async function loadLocalMediaEngine(
  onStage?: (stage: string) => void,
): Promise<FFmpeg> {
  if (engineInstance && engineInstance.loaded) {
    return engineInstance;
  }
  if (engineLoadPromise) {
    return engineLoadPromise;
  }

  engineLoadPromise = (async () => {
    onStage?.("Loading local media engine...");
    const origin =
      typeof window !== "undefined" ? window.location.origin : "";
    const runnerUrl = `${origin}/media-engine/runner/index.js`;
    const mod = (await import(
      /* turbopackIgnore: true */ runnerUrl
    )) as { FFmpeg: typeof FFmpeg };

    const instance = new mod.FFmpeg();
    const coreURL = `${origin}/media-engine/core.js`;
    const wasmURL = `${origin}/media-engine/core.wasm`;

    await instance.load({ coreURL, wasmURL });
    engineInstance = instance;
    return instance;
  })();

  try {
    return await engineLoadPromise;
  } catch (err) {
    engineLoadPromise = null;
    engineInstance = null;
    throw err;
  }
}

function buildTrimArgs(startSec: number | null, endSec: number | null): string[] {
  const args: string[] = [];
  if (startSec !== null) {
    args.push("-ss", startSec.toFixed(3));
  }
  if (endSec !== null) {
    const duration = startSec !== null ? endSec - startSec : endSec;
    if (duration > 0) {
      args.push("-t", duration.toFixed(3));
    }
  }
  return args;
}

function buildAudioArgs(
  inputName: string,
  outputName: string,
  format: LocalAudioOutputFormat,
  bitrate: LocalAudioBitrate,
  startSec: number | null,
  endSec: number | null,
): string[] {
  const trim = buildTrimArgs(startSec, endSec);
  if (format === "wav") {
    return [...trim, "-i", inputName, "-vn", "-c:a", "pcm_s16le", outputName];
  }
  if (format === "m4a") {
    return [
      ...trim,
      "-i",
      inputName,
      "-vn",
      "-c:a",
      "aac",
      "-b:a",
      bitrate,
      "-movflags",
      "+faststart",
      outputName,
    ];
  }
  return [
    ...trim,
    "-i",
    inputName,
    "-vn",
    "-c:a",
    "libmp3lame",
    "-b:a",
    bitrate,
    outputName,
  ];
}

function buildVideoArgs(
  inputName: string,
  outputName: string,
  preset: LocalVideoPreset,
  startSec: number | null,
  endSec: number | null,
): string[] {
  const trim = buildTrimArgs(startSec, endSec);
  if (preset === "remux") {
    return [
      ...trim,
      "-i",
      inputName,
      "-c",
      "copy",
      "-movflags",
      "+faststart",
      outputName,
    ];
  }
  if (preset === "compact") {
    return [
      ...trim,
      "-i",
      inputName,
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "29",
      "-pix_fmt",
      "yuv420p",
      "-vf",
      "scale='min(1280,iw)':-2",
      "-c:a",
      "aac",
      "-b:a",
      "96k",
      "-movflags",
      "+faststart",
      outputName,
    ];
  }
  // Balanced compression
  return [
    ...trim,
    "-i",
    inputName,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "24",
    "-pix_fmt",
    "yuv420p",
    "-vf",
    "scale=trunc(iw/2)*2:trunc(ih/2)*2",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    outputName,
  ];
}

function computeTargetDuration(
  durationSeconds: number | null,
  startSec: number | null,
  endSec: number | null,
): number | null {
  if (startSec !== null && endSec !== null) {
    return Math.max(0.1, endSec - startSec);
  }
  if (endSec !== null) {
    return Math.max(0.1, endSec);
  }
  if (durationSeconds !== null && durationSeconds > 0) {
    if (startSec !== null) {
      return Math.max(0.1, durationSeconds - startSec);
    }
    return durationSeconds;
  }
  return null;
}

const MIME_BY_EXT: Record<string, string> = {
  mp4: "video/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
};

export async function convertLocalMedia(
  options: LocalMediaConvertOptions,
): Promise<LocalMediaConvertResult> {
  const {
    file,
    kind,
    mode,
    videoPreset,
    audioFormat,
    audioBitrate,
    startSec,
    endSec,
    durationSeconds,
    signal,
    onStage,
    onProgress,
  } = options;

  if (signal?.aborted) {
    throw new DOMException("Conversion cancelled", "AbortError");
  }

  const engine = await loadLocalMediaEngine(onStage);

  if (signal?.aborted) {
    throw new DOMException("Conversion cancelled", "AbortError");
  }

  const runToken = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const inputExt = getExtension(file.name) || (kind === "video" ? "mp4" : "mp3");
  const inputName = `in-${runToken}.${inputExt}`;
  const outExt = mode === "video" ? "mp4" : audioFormat;
  const outputName = `out-${runToken}.${outExt}`;
  const targetDuration = computeTargetDuration(
    durationSeconds,
    startSec,
    endSec,
  );

  const handleAbort = () => {
    resetLocalMediaEngine();
  };
  signal?.addEventListener("abort", handleAbort, { once: true });

  const progressHandler = ({
    progress,
    time,
  }: {
    progress: number;
    time: number;
  }) => {
    let pct = 0;
    if (targetDuration && targetDuration > 0 && time > 0) {
      pct = (time / 1_000_000 / targetDuration) * 100;
    } else if (Number.isFinite(progress)) {
      pct = progress * 100;
    }
    const clamped = Math.max(1, Math.min(99, Math.round(pct)));
    onProgress?.(clamped);
  };

  engine.on("progress", progressHandler);

  try {
    onStage?.("Reading file into browser memory...");
    onProgress?.(0);
    const inputBytes = new Uint8Array(await file.arrayBuffer());
    await engine.writeFile(inputName, inputBytes);

    if (signal?.aborted) {
      throw new DOMException("Conversion cancelled", "AbortError");
    }

    onStage?.("Processing locally in your browser...");

    const args =
      mode === "video"
        ? buildVideoArgs(inputName, outputName, videoPreset, startSec, endSec)
        : buildAudioArgs(
            inputName,
            outputName,
            audioFormat,
            audioBitrate,
            startSec,
            endSec,
          );

    let exitCode = await engine.exec(args, -1, { signal });

    // Automatic safe fallback if stream-copy remux fails on incompatible codecs (e.g. WebM -> MP4)
    if (exitCode !== 0 && mode === "video" && videoPreset === "remux") {
      if (signal?.aborted) {
        throw new DOMException("Conversion cancelled", "AbortError");
      }
      onStage?.("Transcoding into MP4 in your browser...");
      try {
        await engine.deleteFile(outputName);
      } catch {
        // Output may not have been created
      }
      const fallbackArgs = buildVideoArgs(
        inputName,
        outputName,
        "compress",
        startSec,
        endSec,
      );
      exitCode = await engine.exec(fallbackArgs, -1, { signal });
    }

    if (signal?.aborted) {
      throw new DOMException("Conversion cancelled", "AbortError");
    }

    if (exitCode !== 0) {
      throw new Error(
        "Could not convert this media file with the selected options.",
      );
    }

    const rawOutput = await engine.readFile(outputName);
    const bytes =
      rawOutput instanceof Uint8Array
        ? new Uint8Array(rawOutput)
        : new TextEncoder().encode(rawOutput);

    if (bytes.byteLength === 0) {
      throw new Error("Conversion produced an empty file.");
    }

    onProgress?.(100);
    const mimeType = MIME_BY_EXT[outExt] || "application/octet-stream";
    const blob = new Blob([bytes], { type: mimeType });
    return {
      blob,
      sizeBytes: blob.size,
      mimeType,
      ext: outExt,
      filename: `${stripExtension(file.name)}.${outExt}`,
    };
  } catch (err) {
    if (signal?.aborted) {
      throw new DOMException("Conversion cancelled", "AbortError");
    }
    throw err;
  } finally {
    signal?.removeEventListener("abort", handleAbort);
    engine.off("progress", progressHandler);
    try {
      await engine.deleteFile(inputName);
    } catch {
      // Ignore cleanup errors if terminated
    }
    try {
      await engine.deleteFile(outputName);
    } catch {
      // Ignore cleanup errors if terminated
    }
  }
}
