"use client";

import {
  Archive,
  ArrowDownToLine,
  Ban,
  Check,
  ChevronDown,
  Film,
  FolderOutput,
  Headphones,
  Image as ImageIcon,
  RotateCcw,
} from "lucide-react";
import { useMemo, useState, type FormEvent, type KeyboardEvent } from "react";
import { AuthenticatedThumb } from "@/components/AuthenticatedThumb";
import { SpotifyWorkbench } from "@/components/SpotifyWorkbench";
import {
  buildTicketedDownloadUrl,
  buildTicketedFileUrl,
  getDownloadUrl,
  getSingleFileUrl,
  isDownloadTicketUsable,
  isHelperMode,
  triggerNativeDownload,
} from "@/lib/api";
import {
  FOLDER_PRESETS,
  extractSourceDomain,
  formatBytes,
  formatDuration,
  formatSpeed,
} from "@/lib/formatters";
import {
  saveJobViaLocalHelper,
  saveOutputsToLocalDirectory,
  supportsDirectoryPicker,
} from "@/lib/fs-save";
import type {
  ContainerFormat,
  CreateJobRequest,
  DirectStreamState,
  DownloadTicketResponse,
  ImageFormatOption,
  JobDeliveryStatus,
  JobMode,
  JobRecord,
  JobStage,
  MediaFormatOption,
  ProbeResponse,
  StreamDownloadRequest,
} from "@/lib/types";

interface StreamWorkbenchProps {
  probe: ProbeResponse | null;
  activeJob: JobRecord | null;
  activeJobToken?: string;
  downloadTicket?: DownloadTicketResponse | null;
  hasCookies?: boolean;
  saveDirName?: string | null;
  jobDeliveryStatus: JobDeliveryStatus;
  jobDeliveryMessage: string | null;
  directStream: DirectStreamState | null;
  isProbing: boolean;
  isWakingEngine: boolean;
  isSubmitting: boolean;
  submitError: string | null;
  onStartTransfer: (payload: CreateJobRequest) => Promise<void>;
  onStartStreamDownload: (
    payload: StreamDownloadRequest,
    meta: { title: string; container: string; formatLabel: string },
  ) => Promise<void>;
  onRequestDownloadTicket?: (
    jobId: string,
    token?: string,
  ) => Promise<DownloadTicketResponse | null>;
  onMarkJobSaved: (job: JobRecord) => void;
  onCancelDirectStream: () => void;
  onCancelJob: (jobId: string) => Promise<void>;
  onResetJobView: () => void;
}

type MediaTab = "video" | "audio" | "image" | "cover";

const VIDEO_CONTAINERS: ReadonlyArray<{ id: ContainerFormat; label: string }> = [
  { id: "mp4", label: "MP4" },
  { id: "mkv", label: "MKV" },
  { id: "webm", label: "WEBM" },
];

const AUDIO_FORMATS: ReadonlyArray<{
  id: ContainerFormat;
  label: string;
  note: string;
  lossless?: boolean;
}> = [
  { id: "mp3", label: "MP3", note: "Universal audio" },
  { id: "m4a", label: "M4A", note: "AAC audio" },
  { id: "flac", label: "FLAC", note: "Lossless", lossless: true },
  { id: "opus", label: "OPUS", note: "Compact web audio" },
  { id: "wav", label: "WAV", note: "Uncompressed PCM", lossless: true },
];

const BITRATES: ReadonlyArray<"320k" | "256k" | "192k" | "128k"> = [
  "320k",
  "256k",
  "192k",
  "128k",
];

const IMAGE_FORMAT_META: ReadonlyArray<{
  id: ImageFormatOption;
  label: string;
  note: string;
}> = [
  { id: "original", label: "Original", note: "Keep source format & pixels" },
  { id: "png", label: "PNG", note: "Lossless sharp graphics" },
  { id: "jpg", label: "JPG", note: "Compact universal photo" },
  { id: "webp", label: "WebP", note: "High-efficiency modern web" },
];

const JPG_QUALITIES = [95, 85, 75] as const;
const WEBP_QUALITIES = [90, 80] as const;

const RESIZE_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  width: number | null;
}> = [
  { id: "original", label: "Original size", width: null },
  { id: "1920", label: "1920px wide", width: 1920 },
  { id: "1080", label: "1080px wide", width: 1080 },
];

function mapStageLabel(stage: JobStage): string {
  switch (stage) {
    case "queued":
    case "probing":
      return "Preparing stream";
    case "downloading":
      return "Downloading video";
    case "converting":
    case "tagging":
    case "packaging":
      return "Merging streams";
    case "completed":
      return "Ready";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

function isJobActive(stage: JobStage): boolean {
  return (
    stage === "queued" ||
    stage === "probing" ||
    stage === "downloading" ||
    stage === "converting" ||
    stage === "tagging" ||
    stage === "packaging"
  );
}

function friendlyCodec(vcodec: string | null, kind: string): string {
  if (!vcodec) return kind === "hls" ? "HLS stream" : "Video";
  const lower = vcodec.toLowerCase();
  if (lower.startsWith("avc") || lower.includes("h264")) return "H.264";
  if (lower.startsWith("hvc") || lower.startsWith("hev") || lower.includes("hevc")) {
    return "HEVC";
  }
  if (lower.startsWith("vp09") || lower === "vp9") return "VP9";
  if (lower.startsWith("av01") || lower.includes("av1")) return "AV1";
  return vcodec.split(".")[0].toUpperCase();
}

function formatSizeOrBitrate(fmt: MediaFormatOption): string {
  if (fmt.filesize_bytes && fmt.filesize_bytes > 0) {
    return formatBytes(fmt.filesize_bytes);
  }
  if (fmt.tbr_kbps && fmt.tbr_kbps > 0) {
    return fmt.tbr_kbps >= 1000
      ? `${(fmt.tbr_kbps / 1000).toFixed(1)} Mbps`
      : `${Math.round(fmt.tbr_kbps)} kbps`;
  }
  return fmt.ext.toUpperCase();
}

function sourceTypeBadge(probe: ProbeResponse): string {
  switch (probe.source_type) {
    case "image":
      return "Image";
    case "audio":
      return "Audio";
    case "hls":
      return "HLS";
    case "playlist":
      return "Playlist";
    default:
      return "Video";
  }
}

export function StreamWorkbench({
  probe,
  activeJob,
  activeJobToken,
  downloadTicket,
  hasCookies = false,
  saveDirName,
  jobDeliveryStatus,
  jobDeliveryMessage,
  directStream,
  isProbing,
  isWakingEngine,
  isSubmitting,
  submitError,
  onStartTransfer,
  onStartStreamDownload,
  onRequestDownloadTicket,
  onMarkJobSaved,
  onCancelDirectStream,
  onCancelJob,
  onResetJobView,
}: StreamWorkbenchProps) {
  const helperMode = isHelperMode();
  const isImageSource = probe?.source_type === "image";
  const isAudioSource = probe?.source_type === "audio";

  const initialTab: MediaTab = isImageSource
    ? "image"
    : isAudioSource
      ? "audio"
      : "video";

  const [mediaTab, setMediaTab] = useState<MediaTab>(initialTab);
  const [mode, setMode] = useState<JobMode>(
    probe?.source_type === "hls"
      ? "hls_remux"
      : isAudioSource
        ? "audio"
        : "video",
  );
  const [container, setContainer] = useState<ContainerFormat>(
    isAudioSource ? "mp3" : "mp4",
  );
  const [qualityPreset, setQualityPreset] = useState("best");
  const [selectedFormatId, setSelectedFormatId] = useState<string>("");
  const [audioBitrate, setAudioBitrate] = useState<"320k" | "256k" | "192k" | "128k">("320k");

  const [imageFormat, setImageFormat] = useState<ImageFormatOption>(
    isImageSource ? "original" : "png",
  );
  const [imageQuality, setImageQuality] = useState<number>(90);
  const [imageMaxWidth, setImageMaxWidth] = useState<number | null>(null);

  const [optionsOpen, setOptionsOpen] = useState(false);
  const [clipStart, setClipStart] = useState("");
  const [clipEnd, setClipEnd] = useState("");
  const [embedMetadata, setEmbedMetadata] = useState(true);
  const [embedThumbnail, setEmbedThumbnail] = useState(false);
  const [embedSubtitles, setEmbedSubtitles] = useState(false);

  const [folderPreset, setFolderPreset] = useState(
    probe && probe.entries.length > 0 ? "by_collection" : "by_creator",
  );
  const [customTitle, setCustomTitle] = useState(probe?.suggested_metadata.title ?? "");
  const [customArtist, setCustomArtist] = useState(probe?.suggested_metadata.artist ?? "");
  const [customAlbum, setCustomAlbum] = useState(probe?.suggested_metadata.album ?? "");
  const [customYear, setCustomYear] = useState(probe?.suggested_metadata.year ?? "");
  const [customGenre, setCustomGenre] = useState(probe?.suggested_metadata.genre ?? "");
  const [selectedEntryIds, setSelectedEntryIds] = useState<Set<string>>(
    () => new Set(probe?.entries.map((e) => e.id) ?? []),
  );
  const [thumbFailed, setThumbFailed] = useState(false);
  const [folderSaveNote, setFolderSaveNote] = useState<string | null>(null);

  const canPickFolder = supportsDirectoryPicker();

  const availableTabs = useMemo<MediaTab[]>(() => {
    if (!probe) return [];
    if (probe.source_type === "image") return ["image"];
    if (probe.source_type === "audio") {
      return probe.thumbnail_url ? ["audio", "cover"] : ["audio"];
    }
    return probe.thumbnail_url ? ["video", "audio", "cover"] : ["video", "audio"];
  }, [probe]);

  const videoQualityOptions = useMemo(() => {
    if (!probe) return [];
    const candidates = probe.formats.filter((f) => f.kind !== "audio_only");
    const byHeight = new Map<number, MediaFormatOption>();
    const scoreFormat = (fmt: MediaFormatOption): number => {
      const vc = (fmt.vcodec || "").toLowerCase();
      let codecBonus = 0;
      if (container === "mp4") {
        if (vc.startsWith("avc") || vc.includes("h264")) codecBonus = 500000;
        else if (fmt.ext === "mp4") codecBonus = 200000;
      } else if (container === "webm") {
        if (vc.includes("vp9") || vc.startsWith("vp09") || fmt.ext === "webm") {
          codecBonus = 500000;
        }
      }
      return (
        codecBonus +
        (fmt.kind === "video_audio" ? 100000 : 0) +
        (fmt.tbr_kbps || 0)
      );
    };
    for (const fmt of candidates) {
      if (!fmt.height) continue;
      const prev = byHeight.get(fmt.height);
      if (!prev) {
        byHeight.set(fmt.height, fmt);
      } else if (scoreFormat(fmt) > scoreFormat(prev)) {
        byHeight.set(fmt.height, fmt);
      }
    }
    return Array.from(byHeight.values())
      .sort((a, b) => (b.height || 0) - (a.height || 0))
      .slice(0, 5);
  }, [probe, container]);

  const allowedImageFormats = useMemo<ImageFormatOption[]>(() => {
    if (mediaTab === "cover") return ["png", "jpg", "webp"];
    const listed = probe?.image_info?.output_formats;
    if (listed && listed.length > 0) {
      return listed.filter((f): f is ImageFormatOption =>
        f === "original" || f === "png" || f === "jpg" || f === "webp",
      );
    }
    return ["original", "png", "jpg", "webp"];
  }, [mediaTab, probe]);

  const activeImageFormat: ImageFormatOption = allowedImageFormats.includes(imageFormat)
    ? imageFormat
    : (allowedImageFormats[0] ?? "png");

  const activeImageQuality =
    activeImageFormat === "jpg"
      ? (JPG_QUALITIES.includes(imageQuality as 95 | 85 | 75) ? imageQuality : 85)
      : activeImageFormat === "webp"
        ? (WEBP_QUALITIES.includes(imageQuality as 90 | 80) ? imageQuality : 90)
        : 90;

  const canResizeImage =
    mediaTab === "cover" ||
    (probe?.image_info?.resize_presets ? probe.image_info.resize_presets.length > 1 : true);

  function switchTab(next: MediaTab) {
    setMediaTab(next);
    if (next === "video") {
      setMode(probe?.source_type === "hls" ? "hls_remux" : "video");
      if (!VIDEO_CONTAINERS.some((c) => c.id === container)) {
        setContainer("mp4");
      }
    } else if (next === "audio") {
      setMode("audio");
      setSelectedFormatId("");
      if (!AUDIO_FORMATS.some((c) => c.id === container)) {
        setContainer("mp3");
      }
    } else if (next === "cover") {
      if (imageFormat === "original") {
        setImageFormat("png");
      }
    }
  }

  function handleTabKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    if (availableTabs.length <= 1) return;
    const idx = availableTabs.indexOf(mediaTab);
    if (idx === -1) return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      switchTab(availableTabs[(idx + 1) % availableTabs.length]);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      switchTab(availableTabs[(idx - 1 + availableTabs.length) % availableTabs.length]);
    }
  }

  async function handleSaveToFolder(job: JobRecord) {
    try {
      setFolderSaveNote("Selecting folder...");
      const count = await saveOutputsToLocalDirectory(
        job.job_id,
        job.outputs,
        (idx, total, name) => {
          setFolderSaveNote(`Writing ${idx}/${total}: ${name}`);
        },
        { jobToken: activeJobToken },
      );
      setFolderSaveNote(`Saved ${count} file(s) to selected folder.`);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        setFolderSaveNote(null);
        return;
      }
      setFolderSaveNote(
        err instanceof Error ? err.message : "Could not write to folder.",
      );
    }
  }

  async function handleSaveToHelperDir(job: JobRecord) {
    try {
      setFolderSaveNote("Saving to local Downlodly folder...");
      const saved = await saveJobViaLocalHelper(job.job_id, activeJobToken);
      setFolderSaveNote(
        `Saved ${saved.saved_count} file(s) to ${saved.directory_name}.`,
      );
      onMarkJobSaved(job);
    } catch (err) {
      setFolderSaveNote(
        err instanceof Error ? err.message : "Could not save to local folder.",
      );
    }
  }

  async function handleHelperTicketDownload(
    job: JobRecord,
    opts: { bundleZip?: boolean; relPath?: string; filename: string },
  ) {
    try {
      let ticket = downloadTicket;
      if (!isDownloadTicketUsable(ticket) && onRequestDownloadTicket) {
        ticket = await onRequestDownloadTicket(job.job_id, activeJobToken);
      }
      if (!ticket) {
        setFolderSaveNote("Could not issue a download ticket. Please retry.");
        return;
      }
      const url = opts.relPath
        ? buildTicketedFileUrl(ticket, opts.relPath)
        : buildTicketedDownloadUrl(ticket, Boolean(opts.bundleZip));
      triggerNativeDownload(url, opts.filename);
      if (!opts.relPath) {
        onMarkJobSaved(job);
      }
    } catch (err) {
      setFolderSaveNote(
        err instanceof Error
          ? err.message
          : "Could not issue a download ticket. Please retry.",
      );
    }
  }

  // Skeleton state while probing
  if (isProbing) {
    return (
      <section
        aria-busy="true"
        aria-live="polite"
        aria-label={isWakingEngine ? "Waking media engine" : "Inspecting media"}
        className="dl-reveal bg-white border border-[#e2e8f0] rounded-2xl p-6 space-y-5 shadow-[0_1px_3px_rgba(15,23,42,0.04)]"
      >
        {isWakingEngine ? (
          <p className="text-sm font-medium text-[#334155]">
            Waking media engine...
          </p>
        ) : null}
        <div className="flex flex-col sm:flex-row gap-4">
          <div className="w-full sm:w-44 aspect-video rounded-lg bg-[#f1f5f9] animate-pulse shrink-0" />
          <div className="flex-1 space-y-2.5 pt-1">
            <div className="h-5 w-4/5 rounded bg-[#f1f5f9] animate-pulse" />
            <div className="h-4 w-1/2 rounded bg-[#f1f5f9] animate-pulse" />
          </div>
        </div>
        <div className="space-y-2.5">
          <div className="h-11 w-full rounded-xl bg-[#f1f5f9] animate-pulse" />
          <div className="h-11 w-full rounded-xl bg-[#f1f5f9] animate-pulse" />
        </div>
      </section>
    );
  }

  // Mode A: Direct Zero-Disk Stream Progress Card
  if (directStream) {
    const streaming = directStream.status === "streaming";
    const completed = directStream.status === "completed";
    const failed = directStream.status === "failed";
    const cancelled = directStream.status === "cancelled";

    const hasKnownTotal = Boolean(directStream.totalBytes && directStream.totalBytes > 0);
    const percent = hasKnownTotal
      ? Math.min(100, Math.round((directStream.loadedBytes / directStream.totalBytes!) * 100))
      : completed
        ? 100
        : 0;

    const badgeText = completed
      ? "Saved"
      : failed
        ? "Failed"
        : cancelled
          ? "Cancelled"
          : "Streaming";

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
        aria-labelledby="direct-stream-title"
        className="dl-reveal bg-white border border-[#e2e8f0] rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.04)] overflow-hidden"
      >
        <div className="p-5 sm:p-6 space-y-5">
          <div className="flex flex-col-reverse sm:flex-row sm:items-start justify-between gap-2.5 sm:gap-3">
            <div className="min-w-0 space-y-1.5">
              <h2
                id="direct-stream-title"
                className="text-[17px] sm:text-[19px] font-semibold text-[#0f172a] break-words leading-snug"
              >
                {directStream.title}
              </h2>
              <p className="text-sm text-[#475569] tabular-nums">
                {directStream.formatLabel}
                {directStream.loadedBytes > 0
                  ? ` · ${formatBytes(directStream.loadedBytes)}`
                  : ""}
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
              aria-valuenow={hasKnownTotal || completed ? percent : undefined}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Direct stream progress"
            >
              {streaming && !hasKnownTotal ? (
                <div className="dl-progress-indeterminate" />
              ) : (
                <div
                  className="dl-progress-fill"
                  style={{
                    transform: `scaleX(${completed ? 1 : percent / 100})`,
                    backgroundColor: failed ? "#b91c1c" : completed ? "#15803d" : "#2563eb",
                  }}
                />
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-[#334155]">
              <span>
                {streaming
                  ? "Streaming directly to your device..."
                  : completed
                    ? helperMode
                      ? "Saved directly to your device via your local helper."
                      : "Saved directly to your device — zero files stored on our servers."
                    : cancelled
                      ? "Transfer cancelled."
                      : "Stream interrupted."}
              </span>
              {hasKnownTotal ? (
                <span className="font-medium tabular-nums shrink-0">
                  {percent}%
                </span>
              ) : directStream.loadedBytes > 0 ? (
                <span className="font-medium tabular-nums shrink-0">
                  {formatBytes(directStream.loadedBytes)}
                </span>
              ) : null}
            </div>
          </div>

          {failed && directStream.error ? (
            <div
              role="alert"
              className="rounded-xl border border-[#fecaca] bg-[#fef2f2] px-4 py-3 space-y-1 text-sm text-[#334155]"
            >
              <p className="font-semibold text-[#991b1b]">
                {directStream.error.title}
              </p>
              <p>{directStream.error.message}</p>
              {directStream.error.hint ? (
                <p className="text-[13px] text-[#475569]">{directStream.error.hint}</p>
              ) : null}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            {completed && directStream.filename ? (
              <span className="text-sm font-medium text-[#15803d] truncate">
                {directStream.filename}
              </span>
            ) : (
              <span />
            )}

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {completed && directStream.blobUrl && directStream.filename ? (
                <a
                  href={directStream.blobUrl}
                  download={directStream.filename}
                  className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 rounded-lg bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-sm font-semibold transition-colors duration-150 cursor-pointer no-underline"
                >
                  <ArrowDownToLine size={15} aria-hidden="true" />
                  <span>Save to Device</span>
                </a>
              ) : null}

              {streaming ? (
                <button
                  type="button"
                  onClick={onCancelDirectStream}
                  className="inline-flex items-center gap-1.5 min-h-[38px] px-4 rounded-lg border border-[#e2e8f0] bg-white hover:bg-[#f8fafc] text-sm font-medium text-[#334155] transition-colors duration-150 cursor-pointer shrink-0"
                >
                  <Ban size={15} aria-hidden="true" />
                  <span>Cancel</span>
                </button>
              ) : probe ? (
                <button
                  type="button"
                  onClick={onResetJobView}
                  className="inline-flex items-center gap-1.5 min-h-[40px] px-4 rounded-lg border border-[#e2e8f0] bg-white hover:bg-[#f8fafc] text-sm font-medium text-[#0f172a] transition-colors duration-150 cursor-pointer shrink-0"
                >
                  <RotateCcw size={15} aria-hidden="true" />
                  <span>Back to formats</span>
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </section>
    );
  }

  // Mode B: One-Time Prepared Job Progress & Auto-Delivery Card
  if (activeJob) {
    const running = isJobActive(activeJob.status);
    const completed = activeJob.status === "completed";
    const failed = activeJob.status === "failed";
    const stageText =
      completed && jobDeliveryStatus === "saving"
        ? "Downloading"
        : completed && jobDeliveryStatus === "saved"
          ? "Saved"
          : activeJob.stage_label || mapStageLabel(activeJob.status);
    const scale = Math.max(0, Math.min(1, activeJob.percent / 100));
    const speedLabel = formatSpeed(activeJob.speed_bps);

    const fillColor = completed
      ? "#15803d"
      : failed
        ? "#b91c1c"
        : "#2563eb";

    const badgeClasses = completed
      ? "bg-[#f0fdf4] text-[#15803d] border-[#bbf7d0]"
      : failed
        ? "bg-[#fef2f2] text-[#b91c1c] border-[#fecaca]"
        : activeJob.status === "cancelled"
          ? "bg-[#f8fafc] text-[#475569] border-[#e2e8f0]"
          : "bg-[#eff6ff] text-[#1d4ed8] border-[#bfdbfe]";

    return (
      <section
        aria-live="polite"
        aria-labelledby="active-job-title"
        className="dl-reveal bg-white border border-[#e2e8f0] rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.04)] overflow-hidden"
      >
        <div className="p-5 sm:p-6 space-y-5">
          <div className="flex flex-col-reverse sm:flex-row sm:items-start justify-between gap-2.5 sm:gap-3">
            <div className="min-w-0 space-y-1.5">
              <h2
                id="active-job-title"
                className="text-[17px] sm:text-[19px] font-semibold text-[#0f172a] break-words leading-snug"
              >
                {activeJob.title}
              </h2>
              <p className="text-sm text-[#475569] tabular-nums">
                {activeJob.container.toUpperCase()}
                {activeJob.total_items > 1
                  ? ` · ${activeJob.current_item_index}/${activeJob.total_items} items`
                  : ""}
                {running && speedLabel ? ` · ${speedLabel}` : ""}
                {completed && activeJob.outputs[0]
                  ? ` · ${formatBytes(activeJob.outputs[0].size_bytes)}`
                  : ""}
              </p>
            </div>

            <span
              className={`self-start inline-flex items-center px-3 py-1 rounded-full text-[13px] font-semibold border shrink-0 ${badgeClasses}`}
            >
              {stageText}
            </span>
          </div>

          <div className="space-y-2.5">
            <div
              className="w-full h-2.5 rounded-full bg-[#e2e8f0] overflow-hidden"
              role="progressbar"
              aria-valuenow={Math.round(activeJob.percent)}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Download progress"
            >
              <div
                className="dl-progress-fill"
                style={{
                  transform: `scaleX(${scale})`,
                  backgroundColor: fillColor,
                }}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-[#334155] tabular-nums">
              <span className="font-medium">{stageText}</span>
              <span className="font-medium">
                {Math.round(activeJob.percent)}%
                {activeJob.total_bytes
                  ? ` · ${formatBytes(activeJob.downloaded_bytes)} / ${formatBytes(activeJob.total_bytes)}`
                  : ""}
              </span>
            </div>
          </div>

          {failed ? (
            <div
              role="alert"
              className="rounded-xl border border-[#fecaca] bg-[#fef2f2] px-4 py-3 text-sm text-[#334155]"
            >
              {activeJob.error_detail?.message ||
                activeJob.error ||
                "Could not process this media stream."}
            </div>
          ) : null}

          {completed && activeJob.outputs.length > 0 ? (
            <div className="space-y-3 pt-1">
              {jobDeliveryStatus === "saved" ? (
                <div className="rounded-xl border border-[#bbf7d0] bg-[#f0fdf4] px-4 py-3 text-sm text-[#166534] flex items-center justify-between gap-3">
                  <span>
                    Download triggered — if your browser blocked automatic downloads, click Save to Device below.
                  </span>
                </div>
              ) : jobDeliveryStatus === "expired" ? (
                <div className="rounded-xl border border-[#e2e8f0] bg-[#f8fafc] px-4 py-3 text-sm text-[#334155]">
                  {jobDeliveryMessage ||
                    "This one-time download has already been used and deleted from the server."}
                </div>
              ) : jobDeliveryStatus === "error" && jobDeliveryMessage ? (
                <div
                  role="alert"
                  className="rounded-xl border border-[#fecaca] bg-[#fef2f2] px-4 py-3 text-sm text-[#991b1b]"
                >
                  {jobDeliveryMessage}
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-2.5">
                {jobDeliveryStatus !== "expired" ? (() => {
                  const bundleZip = activeJob.outputs.length > 1;
                  const downloadFilename = bundleZip
                    ? `downlodly-${activeJob.job_id}.zip`
                    : activeJob.outputs[0]?.filename || `downlodly-${activeJob.job_id}`;
                  const usableTicket = helperMode && isDownloadTicketUsable(downloadTicket)
                    ? downloadTicket
                    : null;
                  const downloadHref = helperMode
                    ? usableTicket
                      ? buildTicketedDownloadUrl(usableTicket, bundleZip)
                      : undefined
                    : getDownloadUrl(
                        activeJob.job_id,
                        bundleZip,
                        activeJobToken,
                      );
                  return helperMode && !usableTicket ? (
                    <button
                      type="button"
                      onClick={() =>
                        void handleHelperTicketDownload(activeJob, {
                          bundleZip,
                          filename: downloadFilename,
                        })
                      }
                      className="inline-flex items-center justify-center gap-2 min-h-[42px] px-5 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-sm font-semibold transition-colors duration-150 flex-1 sm:flex-initial cursor-pointer"
                    >
                      {bundleZip ? (
                        <Archive size={16} aria-hidden="true" />
                      ) : (
                        <ArrowDownToLine size={16} aria-hidden="true" />
                      )}
                      <span>
                        {bundleZip
                          ? `Save Archive (${formatBytes(activeJob.zip_size_bytes)})`
                          : "Save to Device"}
                      </span>
                    </button>
                  ) : (
                    <a
                      href={downloadHref}
                      download={downloadFilename}
                      onClick={(e) => {
                        if (helperMode && !isDownloadTicketUsable(downloadTicket)) {
                          e.preventDefault();
                          void handleHelperTicketDownload(activeJob, {
                            bundleZip,
                            filename: downloadFilename,
                          });
                          return;
                        }
                        onMarkJobSaved(activeJob);
                      }}
                      className="inline-flex items-center justify-center gap-2 min-h-[42px] px-5 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-sm font-semibold transition-colors duration-150 flex-1 sm:flex-initial cursor-pointer no-underline"
                    >
                      {bundleZip ? (
                        <Archive size={16} aria-hidden="true" />
                      ) : (
                        <ArrowDownToLine size={16} aria-hidden="true" />
                      )}
                      <span>
                        {bundleZip
                          ? `Save Archive (${formatBytes(activeJob.zip_size_bytes)})`
                          : "Save to Device"}
                      </span>
                    </a>
                  );
                })() : null}

                {helperMode && jobDeliveryStatus !== "expired" ? (
                  <button
                    type="button"
                    onClick={() => void handleSaveToHelperDir(activeJob)}
                    className="inline-flex items-center justify-center gap-2 min-h-[42px] px-4 rounded-xl bg-white border border-[#e2e8f0] hover:bg-[#f8fafc] text-sm font-medium text-[#0f172a] transition-colors duration-150 cursor-pointer"
                  >
                    <FolderOutput size={16} aria-hidden="true" />
                    <span>Save to {saveDirName || "Downlodly"}</span>
                  </button>
                ) : null}

                {canPickFolder &&
                activeJob.outputs.length > 1 &&
                jobDeliveryStatus !== "expired" ? (
                  <button
                    type="button"
                    onClick={() => void handleSaveToFolder(activeJob)}
                    className="inline-flex items-center justify-center gap-2 min-h-[42px] px-4 rounded-xl bg-white border border-[#e2e8f0] hover:bg-[#f8fafc] text-sm font-medium text-[#0f172a] transition-colors duration-150 cursor-pointer"
                  >
                    <FolderOutput size={16} aria-hidden="true" />
                    <span>Save Folder</span>
                  </button>
                ) : null}

                {probe ? (
                  <button
                    type="button"
                    onClick={onResetJobView}
                    className="inline-flex items-center justify-center gap-1.5 min-h-[42px] px-4 rounded-xl border border-[#e2e8f0] bg-white text-sm font-medium text-[#475569] hover:text-[#0f172a] hover:bg-[#f8fafc] transition-colors duration-150 cursor-pointer"
                  >
                    <RotateCcw size={15} aria-hidden="true" />
                    <span>Formats</span>
                  </button>
                ) : null}
              </div>

              {folderSaveNote ? (
                <p className="text-sm font-medium text-[#15803d]">
                  {folderSaveNote}
                </p>
              ) : null}

              {activeJob.outputs.length > 1 &&
              jobDeliveryStatus !== "expired" ? (
                <ul className="divide-y divide-[#e2e8f0] border-t border-[#e2e8f0] pt-1">
                  {activeJob.outputs.map((out) => {
                    const usableTicket =
                      helperMode && isDownloadTicketUsable(downloadTicket)
                        ? downloadTicket
                        : null;
                    return (
                      <li
                        key={out.relative_path}
                        className="flex items-center justify-between gap-3 py-2.5 text-sm"
                      >
                        <span className="text-[#334155] truncate">
                          {out.relative_path}
                        </span>
                        {helperMode && !usableTicket ? (
                          <button
                            type="button"
                            onClick={() =>
                              void handleHelperTicketDownload(activeJob, {
                                relPath: out.relative_path,
                                filename: out.filename,
                              })
                            }
                            className="font-medium text-[#2563eb] hover:underline shrink-0 tabular-nums cursor-pointer"
                          >
                            {formatBytes(out.size_bytes)}
                          </button>
                        ) : (
                          <a
                            href={
                              helperMode && usableTicket
                                ? buildTicketedFileUrl(usableTicket, out.relative_path)
                                : getSingleFileUrl(
                                    activeJob.job_id,
                                    out.relative_path,
                                    activeJobToken,
                                  )
                            }
                            download={out.filename}
                            onClick={(e) => {
                              if (helperMode && !isDownloadTicketUsable(downloadTicket)) {
                                e.preventDefault();
                                void handleHelperTicketDownload(activeJob, {
                                  relPath: out.relative_path,
                                  filename: out.filename,
                                });
                              }
                            }}
                            className="font-medium text-[#2563eb] hover:underline shrink-0 tabular-nums"
                          >
                            {formatBytes(out.size_bytes)}
                          </a>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </div>
          ) : (
            <div className="flex items-center justify-end gap-2">
              {running ? (
                <button
                  type="button"
                  onClick={() => void onCancelJob(activeJob.job_id)}
                  className="inline-flex items-center gap-1.5 min-h-[38px] px-4 rounded-lg border border-[#e2e8f0] bg-white hover:bg-[#f8fafc] text-sm font-medium text-[#334155] transition-colors duration-150 cursor-pointer"
                >
                  <Ban size={15} aria-hidden="true" />
                  <span>Cancel</span>
                </button>
              ) : probe ? (
                <button
                  type="button"
                  onClick={onResetJobView}
                  className="inline-flex items-center gap-1.5 min-h-[38px] px-4 rounded-lg border border-[#e2e8f0] bg-white hover:bg-[#f8fafc] text-sm font-medium text-[#0f172a] transition-colors duration-150 cursor-pointer"
                >
                  <RotateCcw size={15} aria-hidden="true" />
                  <span>Back to options</span>
                </button>
              ) : null}
            </div>
          )}
        </div>
      </section>
    );
  }

  // Progressive disclosure: render nothing until a URL is inspected
  if (!probe) {
    return null;
  }

  // Dedicated metadata-only Spotify -> open non-DRM source matcher workbench
  if (
    (probe.source_type === "spotify_track" ||
      probe.source_type === "spotify_collection") &&
    probe.spotify_info
  ) {
    return (
      <SpotifyWorkbench
        spotify={probe.spotify_info}
        isSubmitting={isSubmitting}
        submitError={submitError}
        onStartTransfer={onStartTransfer}
      />
    );
  }

  const isPlaylist = probe.entries.length > 0;
  const selectedPlaylistItems = probe.entries.filter((e) =>
    selectedEntryIds.has(e.id),
  );
  const activeAudioSpec = AUDIO_FORMATS.find((f) => f.id === container);
  const sourceDomain = extractSourceDomain(probe.webpage_url || probe.url);
  const directFormat = probe.formats.find((f) => f.format_id === "direct");
  const selectedVideoFmt = videoQualityOptions.find(
    (f) => f.format_id === selectedFormatId,
  );
  const typeLabel = sourceTypeBadge(probe);

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!probe) return;
    if (isPlaylist && selectedPlaylistItems.length === 0) return;

    // 1. Mode A: Image or Cover Art -> in-memory Pillow stream
    if (mediaTab === "image" || mediaTab === "cover") {
      const targetUrl =
        mediaTab === "image" ? (probe.direct_url || probe.url) : probe.thumbnail_url;
      if (!targetUrl) return;
      const extLabel =
        activeImageFormat === "original"
          ? (probe.image_info?.original_format || "img").toUpperCase()
          : activeImageFormat.toUpperCase();
      const titleText =
        mediaTab === "cover" ? `${probe.title} Cover` : customTitle.trim() || probe.title;

      await onStartStreamDownload(
        {
          url: targetUrl,
          kind: "image",
          image_format: activeImageFormat,
          image_quality: activeImageQuality,
          image_max_width: canResizeImage ? imageMaxWidth : null,
          title: titleText,
        },
        {
          title: titleText,
          container: extLabel,
          formatLabel: `${extLabel}${imageMaxWidth ? ` · ${imageMaxWidth}px` : ""}`,
        },
      );
      return;
    }

    const hasTrim = Boolean(clipStart.trim() || clipEnd.trim());

    // 2. Mode A: Audio Extraction (direct zero-disk stream unless trimmed, playlist, artwork embed, or helper cookies requested)
    if (
      mediaTab === "audio" &&
      !isPlaylist &&
      !hasTrim &&
      !embedThumbnail &&
      !(helperMode && hasCookies)
    ) {
      const streamKind =
        isAudioSource && directFormat && directFormat.ext === container
          ? "direct"
          : "audio";
      const rateSuffix = activeAudioSpec?.lossless ? "Lossless" : audioBitrate;

      await onStartStreamDownload(
        {
          url: probe.url,
          kind: streamKind,
          container,
          audio_bitrate: audioBitrate,
          title: customTitle.trim() || probe.title,
          artist: customArtist.trim() || undefined,
          album: customAlbum.trim() || undefined,
          year: customYear.trim() || undefined,
          genre: customGenre.trim() || undefined,
        },
        {
          title: customTitle.trim() || probe.title,
          container,
          formatLabel: `${container.toUpperCase()} · ${rateSuffix}`,
        },
      );
      return;
    }

    // 3. Mode A: Progressive Direct Video File / Public Direct CDN matching container (no trim/subtitles/helper cookies)
    const canStreamDirectVideo =
      mediaTab === "video" &&
      !isPlaylist &&
      !hasTrim &&
      !embedSubtitles &&
      !(helperMode && hasCookies) &&
      ((directFormat &&
        directFormat.ext === container &&
        (!selectedFormatId || selectedFormatId === "direct")) ||
        (Boolean(probe.direct_url) &&
          container === "mp4" &&
          (!selectedFormatId ||
            (selectedVideoFmt?.kind === "video_audio" &&
              selectedVideoFmt?.ext === "mp4"))));

    if (canStreamDirectVideo) {
      await onStartStreamDownload(
        {
          url: probe.direct_url || probe.url,
          kind: "direct",
          container,
          title: customTitle.trim() || probe.title,
        },
        {
          title: customTitle.trim() || probe.title,
          container,
          formatLabel: `${container.toUpperCase()} · Direct`,
        },
      );
      return;
    }

    // 4. Mode B: Server-merged / HLS / trimmed / playlist job -> auto one-time download + instant delete
    const chosenFmtId =
      mediaTab === "video"
        ? selectedFormatId || selectedVideoFmt?.format_id || null
        : null;

    const payload: CreateJobRequest = {
      url: isPlaylist ? undefined : probe.url,
      items: isPlaylist
        ? selectedPlaylistItems.map((entry) => ({
            url: entry.url,
            title: entry.title,
            index: entry.index,
          }))
        : undefined,
      mode,
      format_id: chosenFmtId,
      quality_preset: qualityPreset,
      container,
      audio_bitrate: audioBitrate,
      embed_metadata: embedMetadata,
      embed_thumbnail: embedThumbnail,
      embed_subtitles: embedSubtitles,
      clip_start: clipStart.trim() || undefined,
      clip_end: clipEnd.trim() || undefined,
      organization: {
        folder_template: folderPreset,
        custom_title: isPlaylist ? undefined : customTitle.trim() || undefined,
        custom_artist: customArtist.trim() || undefined,
        custom_album: customAlbum.trim() || undefined,
        custom_year: customYear.trim() || undefined,
        custom_genre: customGenre.trim() || undefined,
      },
    };
    await onStartTransfer(payload);
  }

  const summaryLabel =
    mediaTab === "image" || mediaTab === "cover"
      ? `${activeImageFormat === "original" ? (probe.image_info?.original_format || "ORIGINAL").toUpperCase() : activeImageFormat.toUpperCase()}${
          activeImageFormat === "jpg" || activeImageFormat === "webp"
            ? ` · ${activeImageQuality}%`
            : ""
        }${canResizeImage && imageMaxWidth ? ` · ${imageMaxWidth}px` : ""}`
      : mediaTab === "audio"
        ? `${container.toUpperCase()}${activeAudioSpec?.lossless ? " · Lossless" : ` · ${audioBitrate}`}`
        : `${container.toUpperCase()} · ${selectedFormatId ? qualityPreset : "Best available"}`;

  const previewUrl = probe.image_info?.preview_url || probe.thumbnail_url;

  return (
    <section
      aria-labelledby="workbench-title"
      className="dl-reveal bg-white border border-[#e2e8f0] rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.04)] overflow-hidden"
    >
      {/* Media Header */}
      <div className="p-5 sm:p-6 border-b border-[#e2e8f0]">
        <div className="flex flex-col sm:flex-row gap-4 items-start">
          <div
            className={`relative w-full sm:w-44 rounded-lg overflow-hidden bg-[#f8fafc] border border-[#e2e8f0] shrink-0 flex items-center justify-center ${
              isImageSource ? "h-40 sm:h-32 p-1.5" : "aspect-video"
            }`}
          >
            {previewUrl && !thumbFailed ? (
              <AuthenticatedThumb
                src={previewUrl}
                alt={probe.title}
                onError={() => setThumbFailed(true)}
                className={
                  isImageSource
                    ? "max-w-full max-h-full object-contain rounded"
                    : "w-full h-full object-cover"
                }
                fallback={
                  isImageSource ? (
                    <ImageIcon size={24} aria-hidden="true" className="text-[#94a3b8]" />
                  ) : isAudioSource ? (
                    <Headphones size={24} aria-hidden="true" className="text-[#94a3b8]" />
                  ) : (
                    <Film size={24} aria-hidden="true" className="text-[#94a3b8]" />
                  )
                }
              />
            ) : isImageSource ? (
              <ImageIcon size={24} aria-hidden="true" className="text-[#94a3b8]" />
            ) : isAudioSource ? (
              <Headphones size={24} aria-hidden="true" className="text-[#94a3b8]" />
            ) : (
              <Film size={24} aria-hidden="true" className="text-[#94a3b8]" />
            )}

            {probe.duration_seconds ? (
              <span className="tabular-nums absolute bottom-1.5 right-1.5 px-2 py-0.5 rounded bg-[#0f172a]/85 text-white text-xs font-semibold">
                {formatDuration(probe.duration_seconds)}
              </span>
            ) : null}
          </div>

          <div className="flex-1 min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[13px] font-medium bg-[#f8fafc] border border-[#e2e8f0] text-[#334155]">
                {typeLabel}
              </span>
              <span className="text-sm text-[#475569] truncate">{sourceDomain}</span>
            </div>

            <h2
              id="workbench-title"
              className="text-[17px] sm:text-[19px] font-semibold text-[#0f172a] leading-snug break-words"
            >
              {probe.title}
            </h2>

            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-[#475569]">
              {probe.image_info?.width && probe.image_info?.height ? (
                <span className="tabular-nums">
                  {probe.image_info.width} × {probe.image_info.height}
                </span>
              ) : null}
              {probe.image_info?.original_format ? (
                <>
                  {probe.image_info.width ? <span aria-hidden="true">·</span> : null}
                  <span className="uppercase">
                    {probe.image_info.original_format}
                  </span>
                </>
              ) : null}
              {probe.image_info?.filesize_bytes ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">
                    {formatBytes(probe.image_info.filesize_bytes)}
                  </span>
                </>
              ) : null}
              {probe.duration_seconds ? (
                <span className="tabular-nums">
                  {formatDuration(probe.duration_seconds)}
                </span>
              ) : null}
              {isPlaylist ? (
                <span>{probe.entries.length} items</span>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      <form onSubmit={handleSubmit}>
        {/* Playlist items (when present) */}
        {isPlaylist ? (
          <div className="px-5 sm:px-6 py-4 border-b border-[#e2e8f0] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] font-medium text-[#334155] tabular-nums">
                {selectedPlaylistItems.length} of {probe.entries.length} selected
              </span>
              <div className="flex items-center gap-2 text-[13px]">
                <button
                  type="button"
                  onClick={() =>
                    setSelectedEntryIds(new Set(probe.entries.map((e) => e.id)))
                  }
                  className="text-[#2563eb] font-medium hover:underline cursor-pointer"
                >
                  Select all
                </button>
                <span className="text-[#cbd5e1]" aria-hidden="true">
                  /
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedEntryIds(new Set())}
                  className="text-[#475569] font-medium hover:text-[#0f172a] hover:underline cursor-pointer"
                >
                  Clear
                </button>
              </div>
            </div>

            <div className="max-h-44 overflow-y-auto divide-y divide-[#e2e8f0] border border-[#e2e8f0] rounded-xl">
              {probe.entries.map((entry) => {
                const checked = selectedEntryIds.has(entry.id);
                return (
                  <label
                    key={entry.id}
                    className="flex items-center justify-between gap-3 px-3 py-2.5 text-sm hover:bg-[#f8fafc] cursor-pointer"
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          setSelectedEntryIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(entry.id)) next.delete(entry.id);
                            else next.add(entry.id);
                            return next;
                          });
                        }}
                        className="accent-[#2563eb] shrink-0"
                      />
                      <span className="text-[13px] text-[#475569] tabular-nums shrink-0">
                        {String(entry.index).padStart(2, "0")}
                      </span>
                      <span className="text-[#0f172a] truncate">{entry.title}</span>
                    </span>
                    <span className="text-[13px] text-[#475569] tabular-nums shrink-0">
                      {formatDuration(entry.duration_seconds)}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="p-5 sm:p-6 space-y-5">
          {/* Dynamic Tabs + Secondary Strip */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            {availableTabs.length > 1 ? (
              <div
                role="tablist"
                aria-label="Output format"
                className="inline-flex items-center p-1 rounded-xl bg-[#f8fafc] border border-[#e2e8f0]"
              >
                {availableTabs.includes("video") ? (
                  <button
                    id="tab-video"
                    type="button"
                    role="tab"
                    aria-selected={mediaTab === "video"}
                    onClick={() => switchTab("video")}
                    onKeyDown={handleTabKeyDown}
                    className={`inline-flex items-center justify-center gap-1.5 min-h-[36px] px-2.5 sm:px-3.5 rounded-lg text-[13px] sm:text-sm font-medium whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 cursor-pointer ${
                      mediaTab === "video"
                        ? "bg-white text-[#0f172a] shadow-xs"
                        : "text-[#475569] hover:text-[#0f172a]"
                    }`}
                  >
                    <Film size={15} aria-hidden="true" />
                    <span>Video</span>
                  </button>
                ) : null}

                {availableTabs.includes("audio") ? (
                  <button
                    id="tab-audio"
                    type="button"
                    role="tab"
                    aria-selected={mediaTab === "audio"}
                    onClick={() => switchTab("audio")}
                    onKeyDown={handleTabKeyDown}
                    className={`inline-flex items-center justify-center gap-1.5 min-h-[36px] px-2.5 sm:px-3.5 rounded-lg text-[13px] sm:text-sm font-medium whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 cursor-pointer ${
                      mediaTab === "audio"
                        ? "bg-white text-[#0f172a] shadow-xs"
                        : "text-[#475569] hover:text-[#0f172a]"
                    }`}
                  >
                    <Headphones size={15} aria-hidden="true" />
                    <span>Audio (MP3)</span>
                  </button>
                ) : null}

                {availableTabs.includes("cover") ? (
                  <button
                    id="tab-cover"
                    type="button"
                    role="tab"
                    aria-selected={mediaTab === "cover"}
                    onClick={() => switchTab("cover")}
                    onKeyDown={handleTabKeyDown}
                    className={`inline-flex items-center justify-center gap-1.5 min-h-[36px] px-2.5 sm:px-3.5 rounded-lg text-[13px] sm:text-sm font-medium whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 cursor-pointer ${
                      mediaTab === "cover"
                        ? "bg-white text-[#0f172a] shadow-xs"
                        : "text-[#475569] hover:text-[#0f172a]"
                    }`}
                  >
                    <ImageIcon size={15} aria-hidden="true" />
                    <span>Cover</span>
                  </button>
                ) : null}
              </div>
            ) : (
              <span className="text-sm font-semibold text-[#334155]">
                {mediaTab === "image" ? "Image export" : "Audio export"}
              </span>
            )}

            {mediaTab === "video" ? (
              <div className="flex items-center gap-1.5" role="group" aria-label="Video container">
                {VIDEO_CONTAINERS.map((item) => {
                  const selected = container === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setContainer(item.id)}
                      className={`min-h-[36px] px-3 rounded-lg text-[13px] font-semibold border transition-colors duration-150 cursor-pointer ${
                        selected
                          ? "bg-[#eff6ff] border-[#2563eb] text-[#1d4ed8]"
                          : "bg-white border-[#e2e8f0] text-[#334155] hover:bg-[#f8fafc] hover:text-[#0f172a]"
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            ) : mediaTab === "audio" ? (
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Audio bitrate">
                {BITRATES.map((rate) => {
                  const selected = audioBitrate === rate;
                  return (
                    <button
                      key={rate}
                      type="button"
                      disabled={Boolean(activeAudioSpec?.lossless)}
                      aria-pressed={selected}
                      onClick={() => setAudioBitrate(rate)}
                      className={`min-h-[36px] px-3 rounded-lg text-[13px] font-semibold tabular-nums border transition-colors duration-150 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                        selected && !activeAudioSpec?.lossless
                          ? "bg-[#eff6ff] border-[#2563eb] text-[#1d4ed8]"
                          : "bg-white border-[#e2e8f0] text-[#334155] hover:bg-[#f8fafc] hover:text-[#0f172a]"
                      }`}
                    >
                      {rate}
                    </button>
                  );
                })}
              </div>
            ) : activeImageFormat === "jpg" || activeImageFormat === "webp" ? (
              <div className="flex items-center gap-1.5" role="group" aria-label="Image quality">
                {(activeImageFormat === "jpg" ? JPG_QUALITIES : WEBP_QUALITIES).map((q) => {
                  const selected = activeImageQuality === q;
                  return (
                    <button
                      key={q}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setImageQuality(q)}
                      className={`min-h-[36px] px-3 rounded-lg text-[13px] font-semibold tabular-nums border transition-colors duration-150 cursor-pointer ${
                        selected
                          ? "bg-[#eff6ff] border-[#2563eb] text-[#1d4ed8]"
                          : "bg-white border-[#e2e8f0] text-[#334155] hover:bg-[#f8fafc] hover:text-[#0f172a]"
                      }`}
                    >
                      Q{q}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>

          {/* Selectable Options Panel */}
          {mediaTab === "image" || mediaTab === "cover" ? (
            <div
              role="tabpanel"
              aria-labelledby={mediaTab === "cover" ? "tab-cover" : undefined}
              className="space-y-4"
            >
              <div className="divide-y divide-[#e2e8f0] border border-[#e2e8f0] rounded-xl overflow-hidden">
                {allowedImageFormats.map((fmtId) => {
                  const meta = IMAGE_FORMAT_META.find((m) => m.id === fmtId);
                  if (!meta) return null;
                  const selected = activeImageFormat === fmtId;
                  const labelText =
                    fmtId === "original" && probe.image_info?.original_format
                      ? `Original (${probe.image_info.original_format.toUpperCase()})`
                      : meta.label;
                  return (
                    <button
                      key={fmtId}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setImageFormat(fmtId)}
                      className={`w-full flex items-center justify-between gap-3 px-4 py-3 text-left transition-colors duration-150 cursor-pointer ${
                        selected ? "bg-[#eff6ff]" : "bg-white hover:bg-[#f8fafc]"
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 min-w-0">
                        <span className="text-[15px] font-semibold text-[#0f172a]">
                          {labelText}
                        </span>
                        <span className="text-[13px] text-[#475569]">{meta.note}</span>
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

              {canResizeImage ? (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <span className="text-[13px] font-medium text-[#334155]">
                    Output dimensions
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Resize preset">
                    {RESIZE_PRESETS.map((preset) => {
                      const selected = imageMaxWidth === preset.width;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => setImageMaxWidth(preset.width)}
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
              ) : null}
            </div>
          ) : mediaTab === "video" ? (
            <div
              role="tabpanel"
              aria-labelledby="tab-video"
              className="divide-y divide-[#e2e8f0] border border-[#e2e8f0] rounded-xl overflow-hidden"
            >
              <button
                type="button"
                aria-pressed={!selectedFormatId && qualityPreset === "best"}
                onClick={() => {
                  setSelectedFormatId("");
                  setQualityPreset("best");
                }}
                className={`w-full flex items-center justify-between gap-3 px-4 py-3 text-left transition-colors duration-150 cursor-pointer ${
                  !selectedFormatId && qualityPreset === "best"
                    ? "bg-[#eff6ff]"
                    : "bg-white hover:bg-[#f8fafc]"
                }`}
              >
                <div className="min-w-0">
                  <span className="text-[15px] font-semibold text-[#0f172a] block">
                    Best Available
                  </span>
                  <span className="text-[13px] text-[#475569]">
                    Highest matching video and audio stream
                  </span>
                </div>
                <span
                  className={`w-5 h-5 rounded-full flex items-center justify-center border shrink-0 ${
                    !selectedFormatId && qualityPreset === "best"
                      ? "bg-[#2563eb] border-[#2563eb] text-white"
                      : "border-[#cbd5e1] bg-white"
                  }`}
                >
                  {!selectedFormatId && qualityPreset === "best" ? (
                    <Check size={12} aria-hidden="true" />
                  ) : null}
                </span>
              </button>

              {videoQualityOptions.map((fmt) => {
                const selected = selectedFormatId === fmt.format_id;
                const resLabel = fmt.height
                  ? `${fmt.height}p`
                  : fmt.resolution || "Video";
                return (
                  <button
                    key={fmt.format_id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setSelectedFormatId(fmt.format_id);
                      if (
                        fmt.height &&
                        [2160, 1440, 1080, 720, 480].includes(fmt.height)
                      ) {
                        setQualityPreset(`${fmt.height}p`);
                      }
                    }}
                    className={`w-full flex items-center justify-between gap-3 px-4 py-3 text-left transition-colors duration-150 cursor-pointer ${
                      selected ? "bg-[#eff6ff]" : "bg-white hover:bg-[#f8fafc]"
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 min-w-0">
                      <span className="text-[15px] font-semibold text-[#0f172a] tabular-nums">
                        {resLabel}
                        {fmt.fps && fmt.fps > 30 ? ` ${Math.round(fmt.fps)}fps` : ""}
                      </span>
                      <span className="text-[13px] text-[#475569] truncate tabular-nums">
                        {friendlyCodec(fmt.vcodec, fmt.kind)} · {formatSizeOrBitrate(fmt)}
                      </span>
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
            <div
              role="tabpanel"
              aria-labelledby="tab-audio"
              className="divide-y divide-[#e2e8f0] border border-[#e2e8f0] rounded-xl overflow-hidden"
            >
              {AUDIO_FORMATS.map((fmt) => {
                const selected = container === fmt.id;
                return (
                  <button
                    key={fmt.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setContainer(fmt.id)}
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

          {/* Collapsible Trim & Metadata Drawer (Video & Audio only) */}
          {mediaTab === "video" || mediaTab === "audio" ? (
            <div className="border-t border-[#e2e8f0] pt-3">
              <button
                type="button"
                aria-expanded={optionsOpen}
                onClick={() => setOptionsOpen((prev) => !prev)}
                className="w-full flex items-center justify-between py-1.5 text-[15px] font-medium text-[#334155] hover:text-[#0f172a] transition-colors duration-150 cursor-pointer"
              >
                <span>Trim & Metadata</span>
                <ChevronDown
                  size={17}
                  aria-hidden="true"
                  className={`text-[#475569] transition-transform duration-150 ${
                    optionsOpen ? "rotate-180" : ""
                  }`}
                />
              </button>

              {optionsOpen ? (
                <div className="dl-reveal pt-3 space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label
                        htmlFor="clip-start-input"
                        className="block text-[13px] font-medium text-[#334155] mb-1.5"
                      >
                        Start time (optional)
                      </label>
                      <input
                        id="clip-start-input"
                        type="text"
                        placeholder="00:00"
                        value={clipStart}
                        onChange={(e) => setClipStart(e.target.value)}
                        className="w-full min-h-[40px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm tabular-nums text-[#0f172a] placeholder:text-[#64748b] focus:outline-none focus:border-[#2563eb]"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="clip-end-input"
                        className="block text-[13px] font-medium text-[#334155] mb-1.5"
                      >
                        End time (optional)
                      </label>
                      <input
                        id="clip-end-input"
                        type="text"
                        placeholder="01:30"
                        value={clipEnd}
                        onChange={(e) => setClipEnd(e.target.value)}
                        className="w-full min-h-[40px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm tabular-nums text-[#0f172a] placeholder:text-[#64748b] focus:outline-none focus:border-[#2563eb]"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {!isPlaylist ? (
                      <div className="sm:col-span-2">
                        <label
                          htmlFor="meta-title-input"
                          className="block text-[13px] font-medium text-[#334155] mb-1.5"
                        >
                          Title
                        </label>
                        <input
                          id="meta-title-input"
                          type="text"
                          value={customTitle}
                          onChange={(e) => setCustomTitle(e.target.value)}
                          className="w-full min-h-[40px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                        />
                      </div>
                    ) : null}

                    <div>
                      <label
                        htmlFor="meta-artist-input"
                        className="block text-[13px] font-medium text-[#334155] mb-1.5"
                      >
                        Artist
                      </label>
                      <input
                        id="meta-artist-input"
                        type="text"
                        value={customArtist}
                        onChange={(e) => setCustomArtist(e.target.value)}
                        className="w-full min-h-[40px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="meta-album-input"
                        className="block text-[13px] font-medium text-[#334155] mb-1.5"
                      >
                        Album
                      </label>
                      <input
                        id="meta-album-input"
                        type="text"
                        value={customAlbum}
                        onChange={(e) => setCustomAlbum(e.target.value)}
                        className="w-full min-h-[40px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="meta-year-input"
                        className="block text-[13px] font-medium text-[#334155] mb-1.5"
                      >
                        Year
                      </label>
                      <input
                        id="meta-year-input"
                        type="text"
                        value={customYear}
                        onChange={(e) => setCustomYear(e.target.value)}
                        className="w-full min-h-[40px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm tabular-nums text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="meta-genre-input"
                        className="block text-[13px] font-medium text-[#334155] mb-1.5"
                      >
                        Genre
                      </label>
                      <input
                        id="meta-genre-input"
                        type="text"
                        value={customGenre}
                        onChange={(e) => setCustomGenre(e.target.value)}
                        className="w-full min-h-[40px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                      />
                    </div>
                  </div>

                  {isPlaylist ? (
                    <div>
                      <label
                        htmlFor="folder-preset-select"
                        className="block text-[13px] font-medium text-[#334155] mb-1.5"
                      >
                        Archive folder layout
                      </label>
                      <select
                        id="folder-preset-select"
                        value={folderPreset}
                        onChange={(e) => setFolderPreset(e.target.value)}
                        className="w-full min-h-[40px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                      >
                        {FOLDER_PRESETS.map((preset) => (
                          <option key={preset.id} value={preset.id}>
                            {preset.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5 text-sm text-[#334155]">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={embedMetadata}
                        onChange={(e) => setEmbedMetadata(e.target.checked)}
                        className="accent-[#2563eb]"
                      />
                      <span>Embed metadata</span>
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={embedThumbnail}
                        onChange={(e) => setEmbedThumbnail(e.target.checked)}
                        disabled={!embedMetadata}
                        className="accent-[#2563eb]"
                      />
                      <span>Embed cover art</span>
                    </label>
                    {mediaTab === "video" ? (
                      <label className="inline-flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={embedSubtitles}
                          onChange={(e) => setEmbedSubtitles(e.target.checked)}
                          className="accent-[#2563eb]"
                        />
                        <span>Include English subtitles</span>
                      </label>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {submitError ? (
            <p role="alert" className="text-sm text-[#b91c1c]">
              {submitError}
            </p>
          ) : null}
        </div>

        {/* Footer Action Bar */}
        <div className="px-5 sm:px-6 py-4 bg-[#f8fafc] border-t border-[#e2e8f0] space-y-2">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <span className="text-sm font-medium text-[#334155] truncate tabular-nums">
              {isPlaylist
                ? `${selectedPlaylistItems.length} item(s) · ${summaryLabel}`
                : summaryLabel}
              {(mediaTab === "video" || mediaTab === "audio") && (clipStart || clipEnd)
                ? ` · ${clipStart || "0:00"}–${clipEnd || "end"}`
                : ""}
            </span>

            <button
              type="submit"
              disabled={isSubmitting || (isPlaylist && selectedPlaylistItems.length === 0)}
              className="inline-flex items-center justify-center gap-2 min-h-[44px] px-6 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-55 text-white text-[15px] font-semibold transition-colors duration-150 shrink-0 cursor-pointer disabled:cursor-not-allowed active:translate-y-px"
            >
              <ArrowDownToLine size={17} aria-hidden="true" />
              <span>
                {isSubmitting
                  ? isWakingEngine
                    ? "Waking media engine..."
                    : "Preparing..."
                  : isPlaylist
                    ? `Download (${selectedPlaylistItems.length})`
                    : "Download Now"}
              </span>
            </button>
          </div>

          <p className="text-[13px] text-[#475569] sm:text-right">
            {helperMode
              ? "Processed locally on your device — saved straight from your helper."
              : "Direct one-time download — files are never stored on our servers."}
          </p>
        </div>
      </form>
    </section>
  );
}
