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
  RotateCcw,
} from "lucide-react";
import { useMemo, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  getDownloadUrl,
  getSingleFileUrl,
  getThumbnailProxyUrl,
} from "@/lib/api";
import {
  FOLDER_PRESETS,
  extractSourceDomain,
  formatBytes,
  formatDuration,
  formatSpeed,
} from "@/lib/formatters";
import {
  saveOutputsToLocalDirectory,
  supportsDirectoryPicker,
} from "@/lib/fs-save";
import type {
  ContainerFormat,
  CreateJobRequest,
  JobMode,
  JobRecord,
  JobStage,
  MediaFormatOption,
  ProbeResponse,
} from "@/lib/types";

interface StreamWorkbenchProps {
  probe: ProbeResponse | null;
  activeJob: JobRecord | null;
  isProbing: boolean;
  isWakingEngine: boolean;
  isSubmitting: boolean;
  submitError: string | null;
  onStartTransfer: (payload: CreateJobRequest) => Promise<void>;
  onCancelJob: (jobId: string) => Promise<void>;
  onResetJobView: () => void;
}

type MediaTab = "video" | "audio";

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

function mapStageLabel(stage: JobStage): string {
  switch (stage) {
    case "queued":
    case "probing":
      return "Preparing";
    case "downloading":
    case "converting":
    case "tagging":
    case "packaging":
      return "Processing";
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

export function StreamWorkbench({
  probe,
  activeJob,
  isProbing,
  isWakingEngine,
  isSubmitting,
  submitError,
  onStartTransfer,
  onCancelJob,
  onResetJobView,
}: StreamWorkbenchProps) {
  const [mediaTab, setMediaTab] = useState<MediaTab>("video");
  const [mode, setMode] = useState<JobMode>(
    probe?.source_type === "hls" ? "hls_remux" : "video",
  );
  const [container, setContainer] = useState<ContainerFormat>("mp4");
  const [qualityPreset, setQualityPreset] = useState("best");
  const [selectedFormatId, setSelectedFormatId] = useState<string>("");
  const [audioBitrate, setAudioBitrate] = useState<"320k" | "256k" | "192k" | "128k">("320k");

  const [optionsOpen, setOptionsOpen] = useState(false);
  const [clipStart, setClipStart] = useState("");
  const [clipEnd, setClipEnd] = useState("");
  const [embedMetadata, setEmbedMetadata] = useState(true);
  const [embedThumbnail, setEmbedThumbnail] = useState(true);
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

  const videoQualityOptions = useMemo(() => {
    if (!probe) return [];
    const candidates = probe.formats.filter((f) => f.kind !== "audio_only");
    const byHeight = new Map<number, MediaFormatOption>();
    for (const fmt of candidates) {
      if (!fmt.height) continue;
      const prev = byHeight.get(fmt.height);
      if (!prev) {
        byHeight.set(fmt.height, fmt);
      } else {
        const prevScore =
          (prev.kind === "video_audio" ? 100000 : 0) + (prev.tbr_kbps || 0);
        const curScore =
          (fmt.kind === "video_audio" ? 100000 : 0) + (fmt.tbr_kbps || 0);
        if (curScore > prevScore) byHeight.set(fmt.height, fmt);
      }
    }
    return Array.from(byHeight.values())
      .sort((a, b) => (b.height || 0) - (a.height || 0))
      .slice(0, 5);
  }, [probe]);

  function switchTab(next: MediaTab) {
    setMediaTab(next);
    if (next === "video") {
      setMode(probe?.source_type === "hls" ? "hls_remux" : "video");
      if (!VIDEO_CONTAINERS.some((c) => c.id === container)) {
        setContainer("mp4");
      }
    } else {
      setMode("audio");
      setSelectedFormatId("");
      if (!AUDIO_FORMATS.some((c) => c.id === container)) {
        setContainer("mp3");
      }
    }
  }

  function handleTabKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      switchTab(mediaTab === "video" ? "audio" : "video");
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

  // Skeleton state while probing
  if (isProbing) {
    return (
      <section
        aria-busy="true"
        aria-live="polite"
        aria-label={isWakingEngine ? "Waking media engine" : "Inspecting media stream"}
        className="dl-reveal bg-white border border-[#e2e8f0] rounded-2xl p-6 space-y-5 shadow-[0_1px_3px_rgba(15,23,42,0.04)]"
      >
        {isWakingEngine ? (
          <p className="text-xs font-medium text-[#475569]">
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

  // Processing / Ready state
  if (activeJob) {
    const running = isJobActive(activeJob.status);
    const completed = activeJob.status === "completed";
    const failed = activeJob.status === "failed";
    const stageText = mapStageLabel(activeJob.status);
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
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <h2
                id="active-job-title"
                className="text-base sm:text-lg font-semibold text-[#0f172a] break-words"
              >
                {activeJob.title}
              </h2>
              <p className="text-xs text-[#64748b] font-mono tabular-nums">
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
              className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border shrink-0 ${badgeClasses}`}
            >
              {stageText}
            </span>
          </div>

          <div className="space-y-2">
            <div
              className="w-full h-2 rounded-full bg-[#e2e8f0] overflow-hidden"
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

            <div className="flex items-center justify-between text-xs text-[#64748b] font-mono tabular-nums">
              <span>{stageText}</span>
              <span>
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
              <div className="flex flex-wrap items-center gap-2.5">
                <a
                  href={getDownloadUrl(
                    activeJob.job_id,
                    activeJob.outputs.length > 1,
                  )}
                  download
                  className="inline-flex items-center justify-center gap-2 min-h-[42px] px-5 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-sm font-semibold transition-colors duration-150 no-underline flex-1 sm:flex-initial"
                >
                  {activeJob.outputs.length > 1 ? (
                    <Archive size={16} aria-hidden="true" />
                  ) : (
                    <ArrowDownToLine size={16} aria-hidden="true" />
                  )}
                  <span>
                    {activeJob.outputs.length > 1
                      ? `Save File (${formatBytes(activeJob.zip_size_bytes)})`
                      : "Save File"}
                  </span>
                </a>

                {canPickFolder && activeJob.outputs.length > 1 ? (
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
                    className="inline-flex items-center justify-center gap-1.5 min-h-[42px] px-4 rounded-xl text-sm font-medium text-[#475569] hover:text-[#0f172a] hover:bg-[#f8fafc] transition-colors duration-150 cursor-pointer"
                  >
                    <RotateCcw size={15} aria-hidden="true" />
                    <span>Formats</span>
                  </button>
                ) : null}
              </div>

              {folderSaveNote ? (
                <p className="text-xs font-mono text-[#15803d]">
                  {folderSaveNote}
                </p>
              ) : null}

              {activeJob.outputs.length > 1 ? (
                <ul className="divide-y divide-[#e2e8f0] border-t border-[#e2e8f0] pt-1">
                  {activeJob.outputs.map((out) => (
                    <li
                      key={out.relative_path}
                      className="flex items-center justify-between gap-3 py-2 text-xs"
                    >
                      <span className="font-mono text-[#334155] truncate">
                        {out.relative_path}
                      </span>
                      <a
                        href={getSingleFileUrl(activeJob.job_id, out.relative_path)}
                        download={out.filename}
                        className="font-mono text-[#2563eb] hover:underline shrink-0 tabular-nums"
                      >
                        {formatBytes(out.size_bytes)}
                      </a>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : (
            <div className="flex items-center justify-end gap-2">
              {running ? (
                <button
                  type="button"
                  onClick={() => void onCancelJob(activeJob.job_id)}
                  className="inline-flex items-center gap-1.5 min-h-[36px] px-3.5 rounded-lg border border-[#e2e8f0] bg-white hover:bg-[#f8fafc] text-xs font-medium text-[#334155] transition-colors duration-150 cursor-pointer"
                >
                  <Ban size={14} aria-hidden="true" />
                  <span>Cancel</span>
                </button>
              ) : probe ? (
                <button
                  type="button"
                  onClick={onResetJobView}
                  className="inline-flex items-center gap-1.5 min-h-[36px] px-3.5 rounded-lg border border-[#e2e8f0] bg-white hover:bg-[#f8fafc] text-xs font-medium text-[#0f172a] transition-colors duration-150 cursor-pointer"
                >
                  <RotateCcw size={14} aria-hidden="true" />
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

  const isPlaylist = probe.entries.length > 0;
  const selectedPlaylistItems = probe.entries.filter((e) =>
    selectedEntryIds.has(e.id),
  );
  const activeAudioSpec = AUDIO_FORMATS.find((f) => f.id === container);
  const sourceDomain = extractSourceDomain(probe.webpage_url || probe.url);

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!probe) return;
    if (isPlaylist && selectedPlaylistItems.length === 0) return;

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
      format_id: selectedFormatId || null,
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
    mediaTab === "audio"
      ? `${container.toUpperCase()}${activeAudioSpec?.lossless ? " · Lossless" : ` · ${audioBitrate}`}`
      : `${container.toUpperCase()} · ${selectedFormatId ? qualityPreset : "Best available"}`;

  return (
    <section
      aria-labelledby="workbench-title"
      className="dl-reveal bg-white border border-[#e2e8f0] rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.04)] overflow-hidden"
    >
      {/* Media Header */}
      <div className="p-5 sm:p-6 border-b border-[#e2e8f0]">
        <div className="flex flex-col sm:flex-row gap-4 items-start">
          <div className="relative w-full sm:w-44 aspect-video rounded-lg overflow-hidden bg-[#f8fafc] border border-[#e2e8f0] shrink-0 flex items-center justify-center">
            {probe.thumbnail_url && !thumbFailed ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={getThumbnailProxyUrl(probe.thumbnail_url)}
                alt={probe.title}
                onError={() => setThumbFailed(true)}
                className="w-full h-full object-cover"
              />
            ) : (
              <Film size={24} aria-hidden="true" className="text-[#94a3b8]" />
            )}

            {probe.duration_seconds ? (
              <span className="tabular-nums font-mono absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded bg-[#0f172a]/85 text-white text-[11px] font-medium">
                {formatDuration(probe.duration_seconds)}
              </span>
            ) : null}
          </div>

          <div className="flex-1 min-w-0 space-y-1.5">
            <h2
              id="workbench-title"
              className="text-base sm:text-lg font-semibold text-[#0f172a] leading-snug break-words"
            >
              {probe.title}
            </h2>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[#64748b]">
              <span>{sourceDomain}</span>
              {probe.duration_seconds ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {formatDuration(probe.duration_seconds)}
                  </span>
                </>
              ) : null}
              {probe.source_type === "hls" ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>HLS</span>
                </>
              ) : isPlaylist ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{probe.entries.length} items</span>
                </>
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
              <span className="text-xs font-medium text-[#334155]">
                {selectedPlaylistItems.length} of {probe.entries.length} selected
              </span>
              <div className="flex items-center gap-2 text-xs">
                <button
                  type="button"
                  onClick={() =>
                    setSelectedEntryIds(new Set(probe.entries.map((e) => e.id)))
                  }
                  className="text-[#2563eb] hover:underline cursor-pointer"
                >
                  Select all
                </button>
                <span className="text-[#cbd5e1]" aria-hidden="true">
                  /
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedEntryIds(new Set())}
                  className="text-[#475569] hover:text-[#0f172a] hover:underline cursor-pointer"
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
                    className="flex items-center justify-between gap-3 px-3 py-2 text-sm hover:bg-[#f8fafc] cursor-pointer"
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
                      <span className="font-mono text-xs text-[#64748b] tabular-nums shrink-0">
                        {String(entry.index).padStart(2, "0")}
                      </span>
                      <span className="text-[#0f172a] truncate">{entry.title}</span>
                    </span>
                    <span className="font-mono text-xs text-[#64748b] tabular-nums shrink-0">
                      {formatDuration(entry.duration_seconds)}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        ) : null}

        <div className="p-5 sm:p-6 space-y-5">
          {/* Segmented Control: Video | Audio */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div
              role="tablist"
              aria-label="Output mode"
              className="inline-grid grid-cols-2 p-1 rounded-xl bg-[#f8fafc] border border-[#e2e8f0]"
            >
              <button
                id="tab-video"
                type="button"
                role="tab"
                aria-selected={mediaTab === "video"}
                onClick={() => switchTab("video")}
                onKeyDown={handleTabKeyDown}
                className={`inline-flex items-center justify-center gap-1.5 min-h-[34px] px-4 rounded-lg text-sm font-medium transition-[background-color,color,box-shadow] duration-150 cursor-pointer ${
                  mediaTab === "video"
                    ? "bg-white text-[#0f172a] shadow-xs"
                    : "text-[#475569] hover:text-[#0f172a]"
                }`}
              >
                <Film size={15} aria-hidden="true" />
                <span>Video</span>
              </button>
              <button
                id="tab-audio"
                type="button"
                role="tab"
                aria-selected={mediaTab === "audio"}
                onClick={() => switchTab("audio")}
                onKeyDown={handleTabKeyDown}
                className={`inline-flex items-center justify-center gap-1.5 min-h-[34px] px-4 rounded-lg text-sm font-medium transition-[background-color,color,box-shadow] duration-150 cursor-pointer ${
                  mediaTab === "audio"
                    ? "bg-white text-[#0f172a] shadow-xs"
                    : "text-[#475569] hover:text-[#0f172a]"
                }`}
              >
                <Headphones size={15} aria-hidden="true" />
                <span>Audio</span>
              </button>
            </div>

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
                      className={`min-h-[34px] px-3 rounded-lg text-xs font-mono font-medium border transition-colors duration-150 cursor-pointer ${
                        selected
                          ? "bg-[#eff6ff] border-[#2563eb] text-[#1d4ed8]"
                          : "bg-white border-[#e2e8f0] text-[#475569] hover:bg-[#f8fafc] hover:text-[#0f172a]"
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="flex items-center gap-1.5" role="group" aria-label="Audio bitrate">
                {BITRATES.map((rate) => {
                  const selected = audioBitrate === rate;
                  return (
                    <button
                      key={rate}
                      type="button"
                      disabled={Boolean(activeAudioSpec?.lossless)}
                      aria-pressed={selected}
                      onClick={() => setAudioBitrate(rate)}
                      className={`min-h-[34px] px-2.5 rounded-lg text-xs font-mono font-medium border transition-colors duration-150 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                        selected && !activeAudioSpec?.lossless
                          ? "bg-[#eff6ff] border-[#2563eb] text-[#1d4ed8]"
                          : "bg-white border-[#e2e8f0] text-[#475569] hover:bg-[#f8fafc] hover:text-[#0f172a]"
                      }`}
                    >
                      {rate}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Selectable Quality / Format List */}
          {mediaTab === "video" ? (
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
                  <span className="text-sm font-semibold text-[#0f172a] block">
                    Best Available
                  </span>
                  <span className="text-xs text-[#475569]">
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
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="text-sm font-semibold text-[#0f172a] tabular-nums">
                        {resLabel}
                        {fmt.fps && fmt.fps > 30 ? ` ${Math.round(fmt.fps)}fps` : ""}
                      </span>
                      <span className="text-xs font-mono text-[#475569] truncate tabular-nums">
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
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="text-sm font-semibold text-[#0f172a]">
                        {fmt.label}
                      </span>
                      <span className="text-xs text-[#475569]">{fmt.note}</span>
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

          {/* Collapsible Trim & Metadata Drawer */}
          <div className="border-t border-[#e2e8f0] pt-3">
            <button
              type="button"
              aria-expanded={optionsOpen}
              onClick={() => setOptionsOpen((prev) => !prev)}
              className="w-full flex items-center justify-between py-1.5 text-sm font-medium text-[#334155] hover:text-[#0f172a] transition-colors duration-150 cursor-pointer"
            >
              <span>Trim & Metadata</span>
              <ChevronDown
                size={16}
                aria-hidden="true"
                className={`text-[#64748b] transition-transform duration-150 ${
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
                      className="block text-xs font-medium text-[#475569] mb-1"
                    >
                      Start time (optional)
                    </label>
                    <input
                      id="clip-start-input"
                      type="text"
                      placeholder="00:00"
                      value={clipStart}
                      onChange={(e) => setClipStart(e.target.value)}
                      className="w-full min-h-[38px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm font-mono text-[#0f172a] placeholder:text-[#94a3b8] focus:outline-none focus:border-[#2563eb]"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="clip-end-input"
                      className="block text-xs font-medium text-[#475569] mb-1"
                    >
                      End time (optional)
                    </label>
                    <input
                      id="clip-end-input"
                      type="text"
                      placeholder="01:30"
                      value={clipEnd}
                      onChange={(e) => setClipEnd(e.target.value)}
                      className="w-full min-h-[38px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm font-mono text-[#0f172a] placeholder:text-[#94a3b8] focus:outline-none focus:border-[#2563eb]"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {!isPlaylist ? (
                    <div className="sm:col-span-2">
                      <label
                        htmlFor="meta-title-input"
                        className="block text-xs font-medium text-[#475569] mb-1"
                      >
                        Title
                      </label>
                      <input
                        id="meta-title-input"
                        type="text"
                        value={customTitle}
                        onChange={(e) => setCustomTitle(e.target.value)}
                        className="w-full min-h-[38px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                      />
                    </div>
                  ) : null}

                  <div>
                    <label
                      htmlFor="meta-artist-input"
                      className="block text-xs font-medium text-[#475569] mb-1"
                    >
                      Artist
                    </label>
                    <input
                      id="meta-artist-input"
                      type="text"
                      value={customArtist}
                      onChange={(e) => setCustomArtist(e.target.value)}
                      className="w-full min-h-[38px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="meta-album-input"
                      className="block text-xs font-medium text-[#475569] mb-1"
                    >
                      Album
                    </label>
                    <input
                      id="meta-album-input"
                      type="text"
                      value={customAlbum}
                      onChange={(e) => setCustomAlbum(e.target.value)}
                      className="w-full min-h-[38px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="meta-year-input"
                      className="block text-xs font-medium text-[#475569] mb-1"
                    >
                      Year
                    </label>
                    <input
                      id="meta-year-input"
                      type="text"
                      value={customYear}
                      onChange={(e) => setCustomYear(e.target.value)}
                      className="w-full min-h-[38px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm font-mono text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="meta-genre-input"
                      className="block text-xs font-medium text-[#475569] mb-1"
                    >
                      Genre
                    </label>
                    <input
                      id="meta-genre-input"
                      type="text"
                      value={customGenre}
                      onChange={(e) => setCustomGenre(e.target.value)}
                      className="w-full min-h-[38px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                    />
                  </div>
                </div>

                {isPlaylist ? (
                  <div>
                    <label
                      htmlFor="folder-preset-select"
                      className="block text-xs font-medium text-[#475569] mb-1"
                    >
                      Archive folder layout
                    </label>
                    <select
                      id="folder-preset-select"
                      value={folderPreset}
                      onChange={(e) => setFolderPreset(e.target.value)}
                      className="w-full min-h-[38px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-sm text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                    >
                      {FOLDER_PRESETS.map((preset) => (
                        <option key={preset.id} value={preset.id}>
                          {preset.label}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-[#334155]">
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

          {submitError ? (
            <p role="alert" className="text-sm text-[#b91c1c]">
              {submitError}
            </p>
          ) : null}
        </div>

        {/* Footer Action Bar */}
        <div className="px-5 sm:px-6 py-4 bg-[#f8fafc] border-t border-[#e2e8f0] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <span className="text-xs font-mono text-[#475569] truncate tabular-nums">
            {isPlaylist
              ? `${selectedPlaylistItems.length} item(s) · ${summaryLabel}`
              : summaryLabel}
            {clipStart || clipEnd
              ? ` · ${clipStart || "0:00"}–${clipEnd || "end"}`
              : ""}
          </span>

          <button
            type="submit"
            disabled={isSubmitting || (isPlaylist && selectedPlaylistItems.length === 0)}
            className="inline-flex items-center justify-center gap-2 min-h-[42px] px-6 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-55 text-white text-sm font-semibold transition-colors duration-150 shrink-0 cursor-pointer disabled:cursor-not-allowed active:translate-y-px"
          >
            <ArrowDownToLine size={16} aria-hidden="true" />
            <span>
              {isSubmitting
                ? isWakingEngine
                  ? "Waking media engine..."
                  : "Starting..."
                : isPlaylist
                  ? `Download (${selectedPlaylistItems.length})`
                  : "Download"}
            </span>
          </button>
        </div>
      </form>
    </section>
  );
}
