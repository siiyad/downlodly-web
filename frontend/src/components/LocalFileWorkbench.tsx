"use client";

import {
  ArrowDownToLine,
  Ban,
  Check,
  Film,
  Headphones,
  Image as ImageIcon,
  Loader2,
  RotateCcw,
  Upload,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { ErrorAlertCard } from "@/components/ErrorAlertCard";
import { triggerBlobDownload } from "@/lib/api";
import { formatBytes, formatDuration } from "@/lib/formatters";
import {
  convertLocalImage,
  inspectLocalImage,
  type LocalImageConversionResult,
  type LocalImageFormat,
  type LocalImageMeta,
} from "@/lib/local-image";
import {
  convertLocalMedia,
  detectLocalFileKind,
  inspectLocalMediaMeta,
  loadLocalMediaEngine,
  resetLocalMediaEngine,
  validateTrimRange,
  type LocalAudioBitrate,
  type LocalAudioOutputFormat,
  type LocalMediaConvertResult,
  type LocalMediaMeta,
  type LocalMediaOutputMode,
  type LocalVideoPreset,
} from "@/lib/local-media";
import type { JobRecord, StructuredErrorDetail } from "@/lib/types";

interface LocalFileWorkbenchProps {
  selectedFile: File | null;
  onSelectFile: (file: File | null) => void;
  onRecordHistory: (entry: JobRecord) => void;
}

const IMAGE_FORMATS: ReadonlyArray<{
  id: LocalImageFormat;
  label: string;
  note: string;
}> = [
  { id: "webp", label: "WebP", note: "High-efficiency modern web" },
  { id: "jpg", label: "JPG", note: "Compact universal photo" },
  { id: "png", label: "PNG", note: "Lossless sharp graphics" },
];

const RESIZE_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  width: number | null;
}> = [
  { id: "original", label: "Original", width: null },
  { id: "1920", label: "1920px", width: 1920 },
  { id: "1080", label: "1080px", width: 1080 },
  { id: "720", label: "720px", width: 720 },
];

const VIDEO_PRESETS: ReadonlyArray<{
  id: LocalVideoPreset;
  label: string;
  note: string;
}> = [
  {
    id: "remux",
    label: "Fast Remux (MP4)",
    note: "Original quality without re-encoding when compatible",
  },
  {
    id: "compress",
    label: "Balanced MP4",
    note: "H.264 + AAC compression for smaller file size",
  },
  {
    id: "compact",
    label: "Compact MP4 (720p max)",
    note: "Smallest file size for easy sharing",
  },
];

const AUDIO_FORMATS: ReadonlyArray<{
  id: LocalAudioOutputFormat;
  label: string;
  note: string;
  lossless?: boolean;
}> = [
  { id: "mp3", label: "MP3", note: "Universal audio" },
  { id: "m4a", label: "M4A", note: "AAC audio" },
  { id: "wav", label: "WAV", note: "Uncompressed PCM", lossless: true },
];

const AUDIO_BITRATES: ReadonlyArray<LocalAudioBitrate> = ["320k", "192k", "128k"];

function formatSizeDelta(originalBytes: number, outputBytes: number): string {
  if (!originalBytes || originalBytes <= 0) return "";
  const pct = Math.round(((outputBytes - originalBytes) / originalBytes) * 100);
  if (pct === 0) return "0%";
  return pct > 0 ? `+${pct}%` : `${pct}%`;
}

function buildLocalHistoryRecord(params: {
  title: string;
  mode: "video" | "audio";
  ext: string;
  filename: string;
  sizeBytes: number;
  mimeType: string;
}): JobRecord {
  const nowIso = new Date().toISOString();
  return {
    job_id: `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    status: "completed",
    mode: params.mode,
    container: params.ext.toLowerCase(),
    title: params.title,
    percent: 100,
    speed_bps: null,
    eta_seconds: 0,
    downloaded_bytes: params.sizeBytes,
    total_bytes: params.sizeBytes,
    current_item_index: 1,
    total_items: 1,
    items: [],
    outputs: [
      {
        relative_path: params.filename,
        filename: params.filename,
        size_bytes: params.sizeBytes,
        mime_type: params.mimeType,
        sha256: "",
        embedded_tags: {},
      },
    ],
    zip_ready: false,
    zip_size_bytes: null,
    error: null,
    created_at: nowIso,
    updated_at: nowIso,
    expires_at: nowIso,
    organization_template: "flat",
    fromLocalHistory: true,
    consumed: true,
  };
}

export function LocalFileWorkbench({
  selectedFile,
  onSelectFile,
  onRecordHistory,
}: LocalFileWorkbenchProps) {
  const fileKind = useMemo(
    () => (selectedFile ? detectLocalFileKind(selectedFile) : null),
    [selectedFile],
  );

  if (!selectedFile || !fileKind || fileKind === "unsupported") {
    return (
      <LocalDropzone
        unsupportedError={
          selectedFile && fileKind === "unsupported"
            ? {
                code: "UNSUPPORTED_LOCAL_FILE",
                title: "Unsupported file type",
                message:
                  "Choose a local video, audio, or image file to convert in your browser.",
              }
            : null
        }
        onSelectFile={onSelectFile}
      />
    );
  }

  const fileKey = `${selectedFile.name}:${selectedFile.size}:${selectedFile.lastModified}`;

  if (fileKind === "image") {
    return (
      <LocalImageStudio
        key={fileKey}
        file={selectedFile}
        onSelectFile={onSelectFile}
        onRecordHistory={onRecordHistory}
      />
    );
  }

  return (
    <LocalMediaStudio
      key={fileKey}
      file={selectedFile}
      kind={fileKind}
      onSelectFile={onSelectFile}
      onRecordHistory={onRecordHistory}
    />
  );
}

function LocalDropzone({
  unsupportedError,
  onSelectFile,
}: {
  unsupportedError: StructuredErrorDetail | null;
  onSelectFile: (file: File | null) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);

  function handleFileInputChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) onSelectFile(file);
    e.target.value = "";
  }

  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (!isDragging) setIsDragging(true);
  }

  function handleDragLeave(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) onSelectFile(file);
  }

  return (
    <div className="space-y-4">
      <input
        ref={fileInputRef}
        id="local-file-input"
        type="file"
        accept="image/*,video/*,audio/*,.mkv,.avi,.mov,.flv,.wmv,.webm,.m4v,.m4a,.aac,.ogg,.opus,.flac,.wav,.mp3,.png,.jpg,.jpeg,.webp,.avif,.bmp,.gif,.svg"
        onChange={handleFileInputChange}
        className="sr-only"
      />

      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`dl-reveal bg-white border rounded-2xl p-4 sm:p-5 shadow-[0_2px_12px_-2px_rgba(15,23,42,0.06),0_1px_2px_rgba(15,23,42,0.04)] transition-colors duration-150 ${
          isDragging ? "border-[#2563eb] ring-2 ring-blue-500/20" : "border-[#e2e8f0]"
        }`}
      >
        <div
          className={`rounded-xl border-2 border-dashed px-5 py-8 sm:py-10 text-center space-y-4 transition-colors duration-150 ${
            isDragging
              ? "border-[#2563eb] bg-[#eff6ff]/70"
              : "border-[#cbd5e1] bg-[#f8fafc]/60"
          }`}
        >
          <div className="w-11 h-11 rounded-xl bg-white border border-[#e2e8f0] shadow-xs flex items-center justify-center mx-auto text-[#2563eb]">
            <Upload size={20} aria-hidden="true" />
          </div>

          <div className="space-y-1.5">
            <p className="text-base sm:text-[17px] font-semibold text-[#0f172a]">
              Drop any video, audio, or image file here
            </p>
            <p className="text-sm text-[#475569] max-w-md mx-auto leading-relaxed">
              Convert PNG, JPG & WebP, extract MP3 / WAV / M4A, or trim & compress MP4.
            </p>
          </div>

          <div>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-6 rounded-lg bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-[15px] font-semibold transition-colors duration-150 cursor-pointer active:translate-y-px"
            >
              <Upload size={16} aria-hidden="true" />
              <span>Choose file</span>
            </button>
          </div>
        </div>

        <p className="text-center text-[13px] text-[#475569] pt-3">
          Processed locally in your browser — files never leave your device.
        </p>
      </div>

      {unsupportedError ? (
        <ErrorAlertCard
          error={unsupportedError}
          onDismiss={() => onSelectFile(null)}
        />
      ) : null}
    </div>
  );
}

function LocalImageStudio({
  file,
  onSelectFile,
  onRecordHistory,
}: {
  file: File;
  onSelectFile: (file: File | null) => void;
  onRecordHistory: (entry: JobRecord) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [imageMeta, setImageMeta] = useState<LocalImageMeta | null>(null);
  const [imageFormat, setImageFormat] = useState<LocalImageFormat>(() =>
    file.name.toLowerCase().endsWith(".webp") ? "png" : "webp",
  );
  const [imageQuality, setImageQuality] = useState<number>(90);
  const [imageMaxWidth, setImageMaxWidth] = useState<number | null>(null);
  const [imageResultState, setImageResultState] = useState<{
    signature: string;
    result: LocalImageConversionResult;
  } | null>(null);
  const [imageSavedName, setImageSavedName] = useState<string | null>(null);
  const [fileError, setFileError] = useState<StructuredErrorDetail | null>(null);

  const currentSignature = `${imageFormat}:${imageQuality}:${imageMaxWidth ?? "orig"}`;

  useEffect(() => {
    let active = true;
    let objectUrlToRevoke: string | null = null;

    void inspectLocalImage(file)
      .then((meta) => {
        if (!active) {
          URL.revokeObjectURL(meta.previewUrl);
          return;
        }
        objectUrlToRevoke = meta.previewUrl;
        setImageMeta(meta);
      })
      .catch(() => {
        if (!active) return;
        setFileError({
          code: "IMAGE_DECODE_FAILED",
          title: "Could not read image",
          message: "This image could not be decoded in the browser.",
        });
      });

    return () => {
      active = false;
      if (objectUrlToRevoke) {
        URL.revokeObjectURL(objectUrlToRevoke);
      }
    };
  }, [file]);

  useEffect(() => {
    if (!imageMeta) return;
    let cancelled = false;
    const signature = currentSignature;

    const timer = window.setTimeout(() => {
      void convertLocalImage(file, {
        format: imageFormat,
        quality: imageQuality,
        maxWidth: imageMaxWidth,
      })
        .then((res) => {
          if (cancelled) return;
          setImageResultState({ signature, result: res });
        })
        .catch((err) => {
          if (cancelled) return;
          setFileError({
            code: "IMAGE_ENCODE_FAILED",
            title: "Image conversion failed",
            message:
              err instanceof Error
                ? err.message
                : "Could not convert this image format in your browser.",
          });
        });
    }, 60);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [file, imageMeta, imageFormat, imageQuality, imageMaxWidth, currentSignature]);

  const imageResult =
    imageResultState?.signature === currentSignature
      ? imageResultState.result
      : null;
  const isConvertingImage = Boolean(imageMeta && !imageResult && !fileError);

  function handleFileInputChange(e: ChangeEvent<HTMLInputElement>) {
    const nextFile = e.target.files?.[0];
    if (nextFile) onSelectFile(nextFile);
    e.target.value = "";
  }

  function handleSaveConvertedImage() {
    if (!imageResult) return;
    triggerBlobDownload(imageResult.blob, imageResult.filename);
    setImageSavedName(imageResult.filename);
    onRecordHistory(
      buildLocalHistoryRecord({
        title: imageResult.filename,
        mode: "audio",
        ext: imageResult.ext,
        filename: imageResult.filename,
        sizeBytes: imageResult.sizeBytes,
        mimeType: imageResult.mimeType,
      }),
    );
  }

  const activeResizeLabel = imageResult
    ? `${imageResult.width} × ${imageResult.height}`
    : imageMeta
      ? `${imageMeta.width} × ${imageMeta.height}`
      : "";
  const deltaLabel = imageResult
    ? formatSizeDelta(file.size, imageResult.sizeBytes)
    : "";
  const isSmaller =
    imageResult !== null && imageResult.sizeBytes < file.size;

  return (
    <section
      aria-labelledby="local-image-title"
      className="dl-reveal bg-white border border-[#e2e8f0] rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.04)] overflow-hidden"
    >
      <input
        ref={fileInputRef}
        id="local-image-replace-input"
        type="file"
        accept="image/*,video/*,audio/*,.mkv,.avi,.mov,.flv,.wmv,.webm,.m4v,.m4a,.aac,.ogg,.opus,.flac,.wav,.mp3,.png,.jpg,.jpeg,.webp,.avif,.bmp,.gif,.svg"
        onChange={handleFileInputChange}
        className="sr-only"
      />

      <div className="p-5 sm:p-6 border-b border-[#e2e8f0]">
        <div className="flex flex-col sm:flex-row gap-4 items-start">
          <div className="relative w-full sm:w-44 h-40 sm:h-32 p-1.5 rounded-lg overflow-hidden bg-[#f8fafc] border border-[#e2e8f0] shrink-0 flex items-center justify-center">
            {imageMeta?.previewUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={imageMeta.previewUrl}
                alt={file.name}
                className="max-w-full max-h-full object-contain rounded"
              />
            ) : (
              <ImageIcon size={24} aria-hidden="true" className="text-[#94a3b8]" />
            )}
          </div>

          <div className="flex-1 min-w-0 space-y-2 w-full">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[13px] font-medium bg-[#f8fafc] border border-[#e2e8f0] text-[#334155]">
                  Image
                </span>
                <span className="text-sm text-[#475569]">This device</span>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="text-[13px] font-medium text-[#2563eb] hover:underline cursor-pointer"
                >
                  Replace
                </button>
                <span className="text-[#cbd5e1]" aria-hidden="true">
                  /
                </span>
                <button
                  type="button"
                  onClick={() => onSelectFile(null)}
                  className="text-[13px] font-medium text-[#475569] hover:text-[#0f172a] hover:underline cursor-pointer"
                >
                  Clear
                </button>
              </div>
            </div>

            <h2
              id="local-image-title"
              className="text-[17px] sm:text-[19px] font-semibold text-[#0f172a] leading-snug break-words"
            >
              {file.name}
            </h2>

            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-[#475569] tabular-nums">
              {imageMeta ? (
                <>
                  <span>
                    {imageMeta.width} × {imageMeta.height}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{imageMeta.originalFormat}</span>
                  <span aria-hidden="true">·</span>
                </>
              ) : null}
              <span>{formatBytes(file.size)}</span>
            </div>
          </div>
        </div>
      </div>

      <div className="p-5 sm:p-6 space-y-5">
        {/* Output format selector */}
        <div className="space-y-2">
          <span className="block text-sm font-semibold text-[#334155]">
            Output format
          </span>
          <div className="divide-y divide-[#e2e8f0] border border-[#e2e8f0] rounded-xl overflow-hidden">
            {IMAGE_FORMATS.map((fmt) => {
              const selected = imageFormat === fmt.id;
              return (
                <button
                  key={fmt.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => {
                    setImageFormat(fmt.id);
                    setImageSavedName(null);
                  }}
                  className={`w-full flex items-center justify-between gap-3 px-4 py-3 text-left transition-colors duration-150 cursor-pointer ${
                    selected ? "bg-[#eff6ff]" : "bg-white hover:bg-[#f8fafc]"
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 min-w-0">
                    <span className="text-[15px] font-semibold text-[#0f172a]">
                      {fmt.label}
                    </span>
                    <span className="text-[13px] text-[#475569]">{fmt.note}</span>
                  </div>
                  <span
                    className={`w-5 h-5 rounded-full flex items-center justify-center border shrink-0 ${
                      selected
                        ? "bg-[#2563eb] border-[#2563eb] text-white"
                        : "border-[#cbd5e1] bg-white"
                    }`}
                  >
                    {selected ? <Check size={12} aria-hidden="true" /> : null}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Quality slider (60%-100%) for JPG & WebP */}
        {imageFormat === "jpg" || imageFormat === "webp" ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="local-image-quality-slider"
                className="text-sm font-medium text-[#334155]"
              >
                Quality
              </label>
              <span className="text-sm font-semibold text-[#0f172a] tabular-nums">
                {imageQuality}%
              </span>
            </div>
            <input
              id="local-image-quality-slider"
              type="range"
              min={60}
              max={100}
              step={1}
              value={imageQuality}
              onChange={(e) => {
                setImageQuality(Number(e.target.value));
                setImageSavedName(null);
              }}
              className="w-full accent-[#2563eb] cursor-pointer"
            />
            <div className="flex justify-between text-[13px] text-[#475569] tabular-nums">
              <span>60%</span>
              <span>80%</span>
              <span>100%</span>
            </div>
          </div>
        ) : null}

        {/* Max-width resize */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-medium text-[#334155]">Max width</span>
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="Max width resize"
          >
            {RESIZE_PRESETS.map((preset) => {
              const selected = imageMaxWidth === preset.width;
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => {
                    setImageMaxWidth(preset.width);
                    setImageSavedName(null);
                  }}
                  className={`min-h-[34px] px-3 rounded-lg text-[13px] font-medium tabular-nums border transition-colors duration-150 cursor-pointer ${
                    selected
                      ? "bg-[#eff6ff] border-[#2563eb] text-[#1d4ed8]"
                      : "bg-white border-[#e2e8f0] text-[#334155] hover:bg-[#f8fafc] hover:text-[#0f172a]"
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Original vs Output size preview */}
        <div className="rounded-xl border border-[#e2e8f0] bg-[#f8fafc] px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-sm">
          <div className="flex flex-wrap items-center gap-2 text-[#475569] tabular-nums">
            <span>Original: {formatBytes(file.size)}</span>
            <span aria-hidden="true">→</span>
            <span className="font-semibold text-[#0f172a]">
              Output:{" "}
              {isConvertingImage || !imageResult
                ? "Calculating..."
                : formatBytes(imageResult.sizeBytes)}
            </span>
            {!isConvertingImage && imageResult && deltaLabel ? (
              <span
                className={`inline-flex items-center px-2 py-0.5 rounded text-[13px] font-medium ${
                  isSmaller
                    ? "bg-[#f0fdf4] text-[#15803d] border border-[#bbf7d0]"
                    : "bg-white text-[#334155] border border-[#e2e8f0]"
                }`}
              >
                {deltaLabel}
              </span>
            ) : null}
          </div>

          {activeResizeLabel ? (
            <span className="text-[#475569] tabular-nums">
              {activeResizeLabel}
            </span>
          ) : null}
        </div>

        {fileError ? (
          <ErrorAlertCard error={fileError} onDismiss={() => setFileError(null)} />
        ) : null}
      </div>

      {/* Footer Action Bar */}
      <div className="px-5 sm:px-6 py-4 bg-[#f8fafc] border-t border-[#e2e8f0] space-y-2">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <span className="text-sm font-medium text-[#334155] truncate tabular-nums">
            {imageSavedName
              ? `Saved ${imageSavedName}`
              : `${imageFormat.toUpperCase()}${
                  imageFormat === "jpg" || imageFormat === "webp"
                    ? ` · ${imageQuality}%`
                    : " · Lossless"
                }${imageMaxWidth ? ` · ${imageMaxWidth}px` : ""}`}
          </span>

          <button
            type="button"
            disabled={isConvertingImage || !imageResult}
            onClick={handleSaveConvertedImage}
            className="inline-flex items-center justify-center gap-2 min-h-[44px] px-6 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-55 text-white text-[15px] font-semibold transition-colors duration-150 shrink-0 cursor-pointer disabled:cursor-not-allowed active:translate-y-px"
          >
            {isConvertingImage ? (
              <Loader2 size={17} aria-hidden="true" className="animate-spin" />
            ) : (
              <ArrowDownToLine size={17} aria-hidden="true" />
            )}
            <span>Save {imageFormat.toUpperCase()}</span>
          </button>
        </div>

        <p className="text-[13px] text-[#475569] sm:text-right">
          Processed locally in your browser — files never leave your device.
        </p>
      </div>
    </section>
  );
}

function LocalMediaStudio({
  file,
  kind,
  onSelectFile,
  onRecordHistory,
}: {
  file: File;
  kind: "video" | "audio";
  onSelectFile: (file: File | null) => void;
  onRecordHistory: (entry: JobRecord) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const [mediaMeta, setMediaMeta] = useState<LocalMediaMeta | null>(null);
  const [mediaMode, setMediaMode] = useState<LocalMediaOutputMode>(() =>
    kind === "audio" ? "audio" : "video",
  );
  const [videoPreset, setVideoPreset] = useState<LocalVideoPreset>(() =>
    file.name.toLowerCase().endsWith(".webm") ? "compress" : "remux",
  );
  const [audioFormat, setAudioFormat] = useState<LocalAudioOutputFormat>("mp3");
  const [audioBitrate, setAudioBitrate] = useState<LocalAudioBitrate>("192k");
  const [clipStart, setClipStart] = useState("");
  const [clipEnd, setClipEnd] = useState("");

  const [mediaStatus, setMediaStatus] = useState<
    "idle" | "processing" | "completed" | "failed" | "cancelled"
  >("idle");
  const [mediaStage, setMediaStage] = useState("");
  const [mediaProgress, setMediaProgress] = useState(0);
  const [mediaResult, setMediaResult] = useState<LocalMediaConvertResult | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    void inspectLocalMediaMeta(file, kind).then((meta) => {
      if (!active) return;
      setMediaMeta(meta);
    });

    // Lazy-load the browser WASM engine only after a user selects a local video/audio file
    void loadLocalMediaEngine().catch(() => {
      // Surfacing load errors happens cleanly if/when conversion starts
    });

    return () => {
      active = false;
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, [file, kind]);

  const trimValidation = useMemo(
    () =>
      validateTrimRange(
        clipStart,
        clipEnd,
        mediaMeta?.durationSeconds ?? null,
      ),
    [clipStart, clipEnd, mediaMeta?.durationSeconds],
  );

  function handleFileInputChange(e: ChangeEvent<HTMLInputElement>) {
    const nextFile = e.target.files?.[0];
    if (nextFile) {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      onSelectFile(nextFile);
    }
    e.target.value = "";
  }

  function handleClearFile() {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    onSelectFile(null);
  }

  async function handleStartMediaConvert(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!trimValidation.valid) {
      setMediaError(trimValidation.error || "Check your start and end timestamps.");
      return;
    }

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setMediaError(null);
    setMediaResult(null);
    setMediaProgress(0);
    setMediaStatus("processing");
    setMediaStage("Preparing local media engine...");

    try {
      const result = await convertLocalMedia({
        file,
        kind,
        mode: mediaMode,
        videoPreset,
        audioFormat,
        audioBitrate,
        startSec: trimValidation.startSec,
        endSec: trimValidation.endSec,
        durationSeconds: mediaMeta?.durationSeconds ?? null,
        signal: controller.signal,
        onStage: setMediaStage,
        onProgress: setMediaProgress,
      });

      setMediaResult(result);
      setMediaProgress(100);
      setMediaStatus("completed");
      triggerBlobDownload(result.blob, result.filename);

      onRecordHistory(
        buildLocalHistoryRecord({
          title: result.filename,
          mode: mediaMode,
          ext: result.ext,
          filename: result.filename,
          sizeBytes: result.sizeBytes,
          mimeType: result.mimeType,
        }),
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setMediaStatus("cancelled");
        setMediaStage("Conversion cancelled.");
      } else {
        setMediaStatus("failed");
        setMediaError(
          err instanceof Error
            ? err.message
            : "Could not convert this file in your browser.",
        );
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    }
  }

  function handleCancelMediaConvert() {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    resetLocalMediaEngine();
  }

  function handleTabKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    if (kind !== "video") return;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      setMediaMode((prev) => (prev === "video" ? "audio" : "video"));
    }
  }

  const hiddenFileInput = (
    <input
      ref={fileInputRef}
      id="local-media-replace-input"
      type="file"
      accept="image/*,video/*,audio/*,.mkv,.avi,.mov,.flv,.wmv,.webm,.m4v,.m4a,.aac,.ogg,.opus,.flac,.wav,.mp3,.png,.jpg,.jpeg,.webp,.avif,.bmp,.gif,.svg"
      onChange={handleFileInputChange}
      className="sr-only"
    />
  );

  if (mediaStatus !== "idle") {
    const processing = mediaStatus === "processing";
    const completed = mediaStatus === "completed";
    const failed = mediaStatus === "failed";
    const cancelled = mediaStatus === "cancelled";
    const targetExt = mediaMode === "video" ? "MP4" : audioFormat.toUpperCase();

    const badgeText = completed
      ? "Saved"
      : failed
        ? "Failed"
        : cancelled
          ? "Cancelled"
          : "Processing";

    const badgeClasses = completed
      ? "bg-[#f0fdf4] text-[#15803d] border-[#bbf7d0]"
      : failed
        ? "bg-[#fef2f2] text-[#b91c1c] border-[#fecaca]"
        : cancelled
          ? "bg-[#f8fafc] text-[#475569] border-[#e2e8f0]"
          : "bg-[#eff6ff] text-[#1d4ed8] border-[#bfdbfe]";

    return (
      <section
        aria-live="polite"
        aria-labelledby="local-media-progress-title"
        className="dl-reveal bg-white border border-[#e2e8f0] rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.04)] overflow-hidden"
      >
        {hiddenFileInput}
        <div className="p-5 sm:p-6 space-y-5">
          <div className="flex flex-col-reverse sm:flex-row sm:items-start justify-between gap-2.5 sm:gap-3">
            <div className="min-w-0 space-y-1.5">
              <h2
                id="local-media-progress-title"
                className="text-[17px] sm:text-[19px] font-semibold text-[#0f172a] break-words leading-snug"
              >
                {mediaResult?.filename || file.name}
              </h2>
              <p className="text-sm text-[#475569] tabular-nums">
                {targetExt}
                {mediaMode === "audio" && audioFormat !== "wav"
                  ? ` · ${audioBitrate}`
                  : ""}
                {completed && mediaResult
                  ? ` · ${formatBytes(file.size)} → ${formatBytes(mediaResult.sizeBytes)}`
                  : ` · ${formatBytes(file.size)}`}
              </p>
            </div>

            <span
              className={`self-start inline-flex items-center px-3 py-1 rounded-full text-[13px] font-semibold border shrink-0 ${badgeClasses}`}
            >
              {badgeText}
            </span>
          </div>

          <div className="space-y-2.5">
            <div
              className="w-full h-2.5 rounded-full bg-[#e2e8f0] overflow-hidden"
              role="progressbar"
              aria-valuenow={mediaProgress}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Local conversion progress"
            >
              {processing && mediaProgress === 0 ? (
                <div className="dl-progress-indeterminate" />
              ) : (
                <div
                  className="dl-progress-fill"
                  style={{
                    transform: `scaleX(${completed ? 1 : mediaProgress / 100})`,
                    backgroundColor: failed
                      ? "#b91c1c"
                      : completed
                        ? "#15803d"
                        : "#2563eb",
                  }}
                />
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-[#334155]">
              <span>
                {processing
                  ? mediaStage || "Processing locally in your browser..."
                  : completed
                    ? "Saved directly to your device — files never left your browser."
                    : cancelled
                      ? "Conversion cancelled."
                      : "Conversion failed."}
              </span>
              <span className="font-medium tabular-nums shrink-0">
                {mediaProgress}%
              </span>
            </div>
          </div>

          {failed && mediaError ? (
            <div
              role="alert"
              className="rounded-xl border border-[#fecaca] bg-[#fef2f2] px-4 py-3 text-sm text-[#991b1b]"
            >
              {mediaError}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            {completed && mediaResult ? (
              <button
                type="button"
                onClick={() =>
                  triggerBlobDownload(mediaResult.blob, mediaResult.filename)
                }
                className="inline-flex items-center justify-center gap-2 min-h-[42px] px-4 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-sm font-semibold transition-colors duration-150 cursor-pointer"
              >
                <ArrowDownToLine size={16} aria-hidden="true" />
                <span>Save File Again</span>
              </button>
            ) : (
              <span />
            )}

            <div className="flex flex-wrap items-center gap-2">
              {processing ? (
                <button
                  type="button"
                  onClick={handleCancelMediaConvert}
                  className="inline-flex items-center gap-1.5 min-h-[38px] px-4 rounded-lg border border-[#e2e8f0] bg-white hover:bg-[#f8fafc] text-sm font-medium text-[#334155] transition-colors duration-150 cursor-pointer"
                >
                  <Ban size={15} aria-hidden="true" />
                  <span>Cancel</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setMediaStatus("idle");
                      setMediaError(null);
                    }}
                    className="inline-flex items-center gap-1.5 min-h-[40px] px-4 rounded-lg border border-[#e2e8f0] bg-white hover:bg-[#f8fafc] text-sm font-medium text-[#0f172a] transition-colors duration-150 cursor-pointer"
                  >
                    <RotateCcw size={15} aria-hidden="true" />
                    <span>Back to options</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleClearFile}
                    className="inline-flex items-center gap-1.5 min-h-[40px] px-4 rounded-lg border border-[#e2e8f0] bg-white hover:bg-[#f8fafc] text-sm font-medium text-[#334155] hover:text-[#0f172a] transition-colors duration-150 cursor-pointer"
                  >
                    <span>Convert another</span>
                  </button>
                </>
              )}
            </div>
          </div>

          <p className="text-[13px] text-[#475569] pt-1">
            Processed locally in your browser — files never leave your device.
          </p>
        </div>
      </section>
    );
  }

  const isVideoFile = kind === "video";
  const activeAudioMeta = AUDIO_FORMATS.find((f) => f.id === audioFormat);
  const summaryText =
    mediaMode === "video"
      ? `MP4 · ${
          videoPreset === "remux"
            ? "Fast Remux"
            : videoPreset === "compact"
              ? "Compact 720p"
              : "Balanced"
        }`
      : `${audioFormat.toUpperCase()}${
          activeAudioMeta?.lossless ? " · Lossless" : ` · ${audioBitrate}`
        }`;

  return (
    <section
      aria-labelledby="local-media-title"
      className="dl-reveal bg-white border border-[#e2e8f0] rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.04)] overflow-hidden"
    >
      {hiddenFileInput}

      <div className="p-5 sm:p-6 border-b border-[#e2e8f0]">
        <div className="flex flex-col sm:flex-row gap-4 items-start">
          <div className="relative w-full sm:w-44 aspect-video rounded-lg overflow-hidden bg-[#f8fafc] border border-[#e2e8f0] shrink-0 flex items-center justify-center">
            {isVideoFile ? (
              <Film size={24} aria-hidden="true" className="text-[#94a3b8]" />
            ) : (
              <Headphones size={24} aria-hidden="true" className="text-[#94a3b8]" />
            )}
            {mediaMeta?.durationSeconds ? (
              <span className="tabular-nums absolute bottom-1.5 right-1.5 px-2 py-0.5 rounded bg-[#0f172a]/85 text-white text-xs font-semibold">
                {formatDuration(mediaMeta.durationSeconds)}
              </span>
            ) : null}
          </div>

          <div className="flex-1 min-w-0 space-y-2 w-full">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[13px] font-medium bg-[#f8fafc] border border-[#e2e8f0] text-[#334155]">
                  {isVideoFile ? "Video" : "Audio"}
                </span>
                <span className="text-sm text-[#475569]">This device</span>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="text-[13px] font-medium text-[#2563eb] hover:underline cursor-pointer"
                >
                  Replace
                </button>
                <span className="text-[#cbd5e1]" aria-hidden="true">
                  /
                </span>
                <button
                  type="button"
                  onClick={handleClearFile}
                  className="text-[13px] font-medium text-[#475569] hover:text-[#0f172a] hover:underline cursor-pointer"
                >
                  Clear
                </button>
              </div>
            </div>

            <h2
              id="local-media-title"
              className="text-[17px] sm:text-[19px] font-semibold text-[#0f172a] leading-snug break-words"
            >
              {file.name}
            </h2>

            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-[#475569] tabular-nums">
              {mediaMeta?.width && mediaMeta?.height ? (
                <>
                  <span>
                    {mediaMeta.width} × {mediaMeta.height}
                  </span>
                  <span aria-hidden="true">·</span>
                </>
              ) : null}
              {mediaMeta?.durationSeconds ? (
                <>
                  <span>{formatDuration(mediaMeta.durationSeconds)}</span>
                  <span aria-hidden="true">·</span>
                </>
              ) : null}
              <span>{formatBytes(file.size)}</span>
            </div>
          </div>
        </div>
      </div>

      <form onSubmit={handleStartMediaConvert}>
        <div className="p-5 sm:p-6 space-y-5">
          {/* Mode Tabs + Bitrate strip */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            {isVideoFile ? (
              <div
                role="tablist"
                aria-label="Local conversion mode"
                className="inline-grid grid-cols-2 p-1 rounded-xl bg-[#f8fafc] border border-[#e2e8f0]"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={mediaMode === "video"}
                  onClick={() => setMediaMode("video")}
                  onKeyDown={handleTabKeyDown}
                  className={`inline-flex items-center justify-center gap-1.5 min-h-[34px] px-3.5 rounded-lg text-sm font-medium transition-[background-color,color,box-shadow] duration-150 cursor-pointer ${
                    mediaMode === "video"
                      ? "bg-white text-[#0f172a] shadow-xs"
                      : "text-[#475569] hover:text-[#0f172a]"
                  }`}
                >
                  <Film size={15} aria-hidden="true" />
                  <span>Video (MP4)</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mediaMode === "audio"}
                  onClick={() => setMediaMode("audio")}
                  onKeyDown={handleTabKeyDown}
                  className={`inline-flex items-center justify-center gap-1.5 min-h-[34px] px-3.5 rounded-lg text-sm font-medium transition-[background-color,color,box-shadow] duration-150 cursor-pointer ${
                    mediaMode === "audio"
                      ? "bg-white text-[#0f172a] shadow-xs"
                      : "text-[#475569] hover:text-[#0f172a]"
                  }`}
                >
                  <Headphones size={15} aria-hidden="true" />
                  <span>Extract Audio</span>
                </button>
              </div>
            ) : (
              <span className="text-sm font-semibold text-[#334155]">
                Audio export
              </span>
            )}

            {mediaMode === "audio" ? (
              <div
                className="flex items-center gap-1.5"
                role="group"
                aria-label="Audio bitrate"
              >
                {AUDIO_BITRATES.map((rate) => {
                  const selected = audioBitrate === rate;
                  return (
                    <button
                      key={rate}
                      type="button"
                      disabled={Boolean(activeAudioMeta?.lossless)}
                      aria-pressed={selected}
                      onClick={() => setAudioBitrate(rate)}
                      className={`min-h-[36px] px-3 rounded-lg text-[13px] font-semibold tabular-nums border transition-colors duration-150 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                        selected && !activeAudioMeta?.lossless
                          ? "bg-[#eff6ff] border-[#2563eb] text-[#1d4ed8]"
                          : "bg-white border-[#e2e8f0] text-[#334155] hover:bg-[#f8fafc] hover:text-[#0f172a]"
                      }`}
                    >
                      {rate}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>

          {/* Preset / Format choices */}
          {mediaMode === "video" ? (
            <div className="divide-y divide-[#e2e8f0] border border-[#e2e8f0] rounded-xl overflow-hidden">
              {VIDEO_PRESETS.map((preset) => {
                const selected = videoPreset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setVideoPreset(preset.id)}
                    className={`w-full flex items-center justify-between gap-3 px-4 py-3 text-left transition-colors duration-150 cursor-pointer ${
                      selected ? "bg-[#eff6ff]" : "bg-white hover:bg-[#f8fafc]"
                    }`}
                  >
                    <div className="min-w-0">
                      <span className="text-[15px] font-semibold text-[#0f172a] block">
                        {preset.label}
                      </span>
                      <span className="text-[13px] text-[#475569]">{preset.note}</span>
                    </div>
                    <span
                      className={`w-5 h-5 rounded-full flex items-center justify-center border shrink-0 ${
                        selected
                          ? "bg-[#2563eb] border-[#2563eb] text-white"
                          : "border-[#cbd5e1] bg-white"
                      }`}
                    >
                      {selected ? <Check size={12} aria-hidden="true" /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="divide-y divide-[#e2e8f0] border border-[#e2e8f0] rounded-xl overflow-hidden">
              {AUDIO_FORMATS.map((fmt) => {
                const selected = audioFormat === fmt.id;
                return (
                  <button
                    key={fmt.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setAudioFormat(fmt.id)}
                    className={`w-full flex items-center justify-between gap-3 px-4 py-3 text-left transition-colors duration-150 cursor-pointer ${
                      selected ? "bg-[#eff6ff]" : "bg-white hover:bg-[#f8fafc]"
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 min-w-0">
                      <span className="text-[15px] font-semibold text-[#0f172a]">
                        {fmt.label}
                      </span>
                      <span className="text-[13px] text-[#475569]">{fmt.note}</span>
                    </div>
                    <span
                      className={`w-5 h-5 rounded-full flex items-center justify-center border shrink-0 ${
                        selected
                          ? "bg-[#2563eb] border-[#2563eb] text-white"
                          : "border-[#cbd5e1] bg-white"
                      }`}
                    >
                      {selected ? <Check size={12} aria-hidden="true" /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Trim Start / End */}
          <div className="border-t border-[#e2e8f0] pt-4 space-y-2.5">
            <span className="block text-sm font-medium text-[#334155]">
              Trim timestamps (optional)
            </span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="local-clip-start"
                  className="block text-[13px] font-medium text-[#334155] mb-1.5"
                >
                  Start time
                </label>
                <input
                  id="local-clip-start"
                  type="text"
                  placeholder="00:00"
                  value={clipStart}
                  onChange={(e) => {
                    setClipStart(e.target.value);
                    if (mediaError) setMediaError(null);
                  }}
                  className="w-full min-h-[40px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm tabular-nums text-[#0f172a] placeholder:text-[#64748b] focus:outline-none focus:border-[#2563eb]"
                />
              </div>
              <div>
                <label
                  htmlFor="local-clip-end"
                  className="block text-[13px] font-medium text-[#334155] mb-1.5"
                >
                  End time
                </label>
                <input
                  id="local-clip-end"
                  type="text"
                  placeholder={
                    mediaMeta?.durationSeconds
                      ? formatDuration(mediaMeta.durationSeconds)
                      : "01:30"
                  }
                  value={clipEnd}
                  onChange={(e) => {
                    setClipEnd(e.target.value);
                    if (mediaError) setMediaError(null);
                  }}
                  className="w-full min-h-[40px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm tabular-nums text-[#0f172a] placeholder:text-[#64748b] focus:outline-none focus:border-[#2563eb]"
                />
              </div>
            </div>
            {!trimValidation.valid && trimValidation.error ? (
              <p role="alert" className="text-[13px] text-[#b91c1c]">
                {trimValidation.error}
              </p>
            ) : null}
          </div>

          {mediaError ? (
            <p role="alert" className="text-sm text-[#b91c1c]">
              {mediaError}
            </p>
          ) : null}
        </div>

        {/* Footer Action Bar */}
        <div className="px-5 sm:px-6 py-4 bg-[#f8fafc] border-t border-[#e2e8f0] space-y-2">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <span className="text-sm font-medium text-[#334155] truncate tabular-nums">
              {summaryText}
              {clipStart.trim() || clipEnd.trim()
                ? ` · ${clipStart.trim() || "00:00"}–${clipEnd.trim() || "end"}`
                : ""}
            </span>

            <button
              type="submit"
              disabled={!trimValidation.valid}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-6 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-55 text-white text-[15px] font-semibold transition-colors duration-150 shrink-0 cursor-pointer disabled:cursor-not-allowed active:translate-y-px"
            >
              <ArrowDownToLine size={17} aria-hidden="true" />
              <span>Convert & Save</span>
            </button>
          </div>

          <p className="text-[13px] text-[#475569] sm:text-right">
            Processed locally in your browser — files never leave your device.
          </p>
        </div>
      </form>
    </section>
  );
}
