"use client";

import {
  ArrowDownToLine,
  CheckCircle2,
  Circle,
  Film,
  FolderTree,
  Headphones,
  Radio,
  Scissors,
  Sparkles,
  Subtitles,
  Tag,
} from "lucide-react";
import { useMemo, useState, type FormEvent, type KeyboardEvent } from "react";
import { getThumbnailProxyUrl } from "@/lib/api";
import {
  FOLDER_PRESETS,
  formatBytes,
  formatDuration,
  previewOrganizedPath,
} from "@/lib/formatters";
import type {
  ContainerFormat,
  CreateJobRequest,
  JobMode,
  MediaFormatOption,
  ProbeResponse,
} from "@/lib/types";

interface StreamWorkbenchProps {
  apiBaseUrl: string;
  probe: ProbeResponse | null;
  isProbing: boolean;
  isSubmitting: boolean;
  submitError: string | null;
  sessionCookies: string;
  onStartTransfer: (payload: CreateJobRequest) => Promise<void>;
}

type WorkbenchTab = "video" | "audio" | "clip" | "organize";

const VIDEO_CONTAINERS: ReadonlyArray<{ id: ContainerFormat; label: string }> = [
  { id: "mp4", label: "MP4" },
  { id: "mkv", label: "MKV" },
  { id: "webm", label: "WEBM" },
];

const AUDIO_FORMATS: ReadonlyArray<{
  id: ContainerFormat;
  label: string;
  subtitle: string;
  lossless?: boolean;
}> = [
  { id: "mp3", label: "MP3", subtitle: "Universal ID3v2" },
  { id: "m4a", label: "M4A", subtitle: "Apple AAC container" },
  { id: "flac", label: "FLAC", subtitle: "Lossless archive", lossless: true },
  { id: "opus", label: "OPUS", subtitle: "High-efficiency web" },
  { id: "wav", label: "WAV", subtitle: "Uncompressed PCM", lossless: true },
];

const BITRATES: ReadonlyArray<"320k" | "256k" | "192k" | "128k"> = [
  "320k",
  "256k",
  "192k",
  "128k",
];

const CAPABILITY_TILES = [
  {
    icon: Radio,
    title: "HLS & Open Video",
    description: "Remux .m3u8 manifests and direct streams to MP4, MKV, or WebM.",
  },
  {
    icon: Headphones,
    title: "Studio Audio Extract",
    description: "Export MP3, M4A, FLAC, Opus, or WAV up to 320 kbps.",
  },
  {
    icon: Scissors,
    title: "Time-Range Clipping",
    description: "Trim exact start and end timestamps directly via FFmpeg.",
  },
  {
    icon: FolderTree,
    title: "Metadata & Folders",
    description: "Embed ID3/MP4 artwork and save organized directory trees.",
  },
] as const;

function friendlyCodec(vcodec: string | null, kind: string): string {
  if (!vcodec) return kind === "hls" ? "HLS stream" : "Video stream";
  const lower = vcodec.toLowerCase();
  if (lower.startsWith("avc") || lower.includes("h264")) return "H.264";
  if (lower.startsWith("hvc") || lower.startsWith("hev") || lower.includes("hevc")) return "HEVC";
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
  apiBaseUrl,
  probe,
  isProbing,
  isSubmitting,
  submitError,
  sessionCookies,
  onStartTransfer,
}: StreamWorkbenchProps) {
  const [activeTab, setActiveTab] = useState<WorkbenchTab>("video");
  const [mode, setMode] = useState<JobMode>(
    probe?.source_type === "hls" ? "hls_remux" : "video",
  );
  const [container, setContainer] = useState<ContainerFormat>("mp4");
  const [qualityPreset, setQualityPreset] = useState("best");
  const [selectedFormatId, setSelectedFormatId] = useState<string>("");
  const [audioBitrate, setAudioBitrate] = useState<"320k" | "256k" | "192k" | "128k">("320k");
  const [clipStart, setClipStart] = useState("");
  const [clipEnd, setClipEnd] = useState("");
  const [embedMetadata, setEmbedMetadata] = useState(true);
  const [embedThumbnail, setEmbedThumbnail] = useState(true);
  const [embedSubtitles, setEmbedSubtitles] = useState(false);

  const [folderPreset, setFolderPreset] = useState(
    probe && probe.entries.length > 0 ? "by_collection" : "by_creator",
  );
  const [customTemplate, setCustomTemplate] = useState("{uploader}/{album}/{index} - {title}");
  const [customTitle, setCustomTitle] = useState(probe?.suggested_metadata.title ?? "");
  const [customArtist, setCustomArtist] = useState(probe?.suggested_metadata.artist ?? "");
  const [customAlbum, setCustomAlbum] = useState(probe?.suggested_metadata.album ?? "");
  const [customYear, setCustomYear] = useState(probe?.suggested_metadata.year ?? "");
  const [customGenre, setCustomGenre] = useState(probe?.suggested_metadata.genre ?? "");
  const [selectedEntryIds, setSelectedEntryIds] = useState<Set<string>>(
    () => new Set(probe?.entries.map((e) => e.id) ?? []),
  );

  function selectTab(tab: WorkbenchTab) {
    setActiveTab(tab);
    if (tab === "video") {
      setMode(probe?.source_type === "hls" ? "hls_remux" : "video");
      if (!VIDEO_CONTAINERS.some((c) => c.id === container)) {
        setContainer("mp4");
      }
    } else if (tab === "audio") {
      setMode("audio");
      setSelectedFormatId("");
      if (!AUDIO_FORMATS.some((c) => c.id === container)) {
        setContainer("mp3");
      }
    }
  }

  function handleTabKeyDown(e: KeyboardEvent<HTMLButtonElement>, currentIdx: number) {
    const order: WorkbenchTab[] = ["video", "audio", "clip", "organize"];
    if (e.key === "ArrowRight") {
      e.preventDefault();
      selectTab(order[(currentIdx + 1) % order.length]);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      selectTab(order[(currentIdx - 1 + order.length) % order.length]);
    }
  }

  const effectiveTemplate = folderPreset === "custom" ? customTemplate : folderPreset;

  const videoQualityCards = useMemo(() => {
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
      .slice(0, 4);
  }, [probe]);

  const previewPath = useMemo(() => {
    if (!probe) return "";
    const firstEntry =
      probe.entries.length > 0
        ? probe.entries.find((e) => selectedEntryIds.has(e.id)) || probe.entries[0]
        : null;
    return previewOrganizedPath(
      effectiveTemplate,
      {
        title: firstEntry ? firstEntry.title : customTitle || probe.title,
        uploader: customArtist || probe.uploader,
        artist: customArtist || probe.uploader,
        album: customAlbum || probe.suggested_metadata.album,
        year: customYear || probe.suggested_metadata.year,
        genre: customGenre || probe.suggested_metadata.genre,
        index: firstEntry ? firstEntry.index : 1,
      },
      container,
    );
  }, [
    probe,
    effectiveTemplate,
    selectedEntryIds,
    customTitle,
    customArtist,
    customAlbum,
    customYear,
    customGenre,
    container,
  ]);

  if (isProbing) {
    return (
      <section className="studio-panel p-6" aria-busy="true" aria-label="Inspecting media stream">
        <div className="flex flex-col sm:flex-row gap-5">
          <div className="studio-skeleton w-full sm:w-56 aspect-video shrink-0" />
          <div className="flex-1 space-y-3">
            <div className="studio-skeleton h-5 w-36" />
            <div className="studio-skeleton h-7 w-4/5" />
            <div className="studio-skeleton h-4 w-2/3" />
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-6">
          <div className="studio-skeleton h-20 w-full" />
          <div className="studio-skeleton h-20 w-full" />
        </div>
      </section>
    );
  }

  if (!probe) {
    return (
      <section className="studio-panel p-6 sm:p-7" aria-labelledby="workbench-empty-heading">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-5">
          <div>
            <h2 id="workbench-empty-heading" className="text-lg font-bold">
              Media Workbench
            </h2>
            <p className="text-sm mt-1" style={{ color: "var(--color-muted)" }}>
              Inspect any public stream above to configure format presets, clip ranges, and folder templates.
            </p>
          </div>
          <span className="studio-chip">Ready for URL</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {CAPABILITY_TILES.map((item) => {
            const Icon = item.icon;
            return (
              <div key={item.title} className="studio-well flex items-start gap-3.5">
                <span
                  className="p-2 rounded-lg shrink-0"
                  style={{
                    background: "var(--color-paper-2)",
                    border: "1px solid var(--color-rule)",
                    color: "var(--color-accent-text)",
                  }}
                  aria-hidden="true"
                >
                  <Icon size={18} />
                </span>
                <div className="space-y-1 min-w-0">
                  <h3 className="text-sm font-semibold">{item.title}</h3>
                  <p className="text-xs leading-relaxed" style={{ color: "var(--color-muted)" }}>
                    {item.description}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    );
  }

  const selectableFormats = probe.formats.filter((f) =>
    mode === "audio" ? f.kind === "audio_only" : f.kind !== "audio_only",
  );
  const selectedPlaylistItems = probe.entries.filter((e) => selectedEntryIds.has(e.id));
  const isPlaylist = probe.entries.length > 0;
  const activeAudioSpec = AUDIO_FORMATS.find((f) => f.id === container);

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
      cookies_txt: sessionCookies.trim() ? sessionCookies : undefined,
      organization: {
        folder_template: effectiveTemplate,
        custom_title: isPlaylist ? undefined : customTitle.trim() || undefined,
        custom_artist: customArtist.trim() || undefined,
        custom_album: customAlbum.trim() || undefined,
        custom_year: customYear.trim() || undefined,
        custom_genre: customGenre.trim() || undefined,
      },
    };
    await onStartTransfer(payload);
  }

  return (
    <section className="studio-panel overflow-hidden" aria-labelledby="workbench-title">
      <div className="studio-panel-header">
        <div className="flex flex-col sm:flex-row gap-5 items-start">
          <div
            className="relative w-full sm:w-56 aspect-video rounded-lg overflow-hidden shrink-0 flex items-center justify-center"
            style={{
              background: "var(--color-well)",
              border: "1px solid var(--color-rule)",
            }}
          >
            {probe.thumbnail_url ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={getThumbnailProxyUrl(apiBaseUrl, probe.thumbnail_url)}
                alt={probe.title}
                className="w-full h-full object-cover"
              />
            ) : (
              <Film size={28} aria-hidden="true" style={{ color: "var(--color-muted)" }} />
            )}

            {probe.duration_seconds ? (
              <span
                className="studio-mono absolute bottom-2 right-2 px-2 py-0.5 rounded text-[11px] font-medium"
                style={{
                  background: "color-mix(in oklab, var(--color-well) 90%, transparent)",
                  border: "1px solid var(--color-rule)",
                  color: "var(--color-ink)",
                }}
              >
                {formatDuration(probe.duration_seconds)}
              </span>
            ) : null}
          </div>

          <div className="flex-1 min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span
                className="studio-mono px-2.5 py-0.5 rounded-full font-medium"
                style={{
                  background: "var(--color-success-soft)",
                  border: "1px solid var(--color-success-border)",
                  color: "var(--color-success)",
                }}
              >
                {probe.source_type === "hls"
                  ? "HLS .m3u8"
                  : probe.source_type === "playlist"
                    ? `Playlist (${probe.entries.length})`
                    : "Direct video"}
              </span>
              <span className="studio-mono" style={{ color: "var(--color-muted)" }}>
                {probe.uploader === "Generic"
                  ? (() => {
                      try {
                        return new URL(probe.url).hostname;
                      } catch {
                        return "Open Stream";
                      }
                    })()
                  : probe.uploader}
              </span>
              {probe.extractor &&
              probe.extractor.toLowerCase() !== "generic" &&
              probe.extractor.toLowerCase() !== probe.uploader.toLowerCase() ? (
                <span className="studio-mono" style={{ color: "var(--color-muted-2)" }}>
                  {probe.extractor}
                </span>
              ) : null}
            </div>

            <h2
              id="workbench-title"
              className="text-lg sm:text-2xl font-bold break-words"
              style={{ color: "var(--color-ink)" }}
            >
              {probe.title}
            </h2>

            <div
              className="flex flex-wrap items-center gap-4 pt-0.5 text-xs studio-mono"
              style={{ color: "var(--color-muted)" }}
            >
              <span className="inline-flex items-center gap-1.5">
                <Film size={14} aria-hidden="true" style={{ color: "var(--color-accent)" }} />
                <span>{probe.formats.length} stream(s) detected</span>
              </span>
              {probe.has_subtitles ? (
                <span className="inline-flex items-center gap-1.5">
                  <Subtitles size={14} aria-hidden="true" style={{ color: "var(--color-accent)" }} />
                  <span>Subtitles available</span>
                </span>
              ) : null}
              <span className="inline-flex items-center gap-1.5">
                <CheckCircle2 size={14} aria-hidden="true" style={{ color: "var(--color-success)" }} />
                <span>{probe.is_live ? "Live feed" : "Non-DRM stream"}</span>
              </span>
            </div>
          </div>
        </div>
      </div>

      <form onSubmit={handleSubmit}>
        {isPlaylist ? (
          <div
            className="p-5 sm:p-6 space-y-3"
            style={{ borderBottom: "1px solid var(--color-rule-2)" }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-semibold">
                Playlist items ({selectedPlaylistItems.length} of {probe.entries.length} selected)
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  className="studio-btn studio-btn-sm"
                  onClick={() => setSelectedEntryIds(new Set(probe.entries.map((e) => e.id)))}
                >
                  Select all
                </button>
                <button
                  type="button"
                  className="studio-btn studio-btn-sm"
                  onClick={() => setSelectedEntryIds(new Set())}
                >
                  Clear
                </button>
              </div>
            </div>

            <div
              className="max-h-52 overflow-y-auto rounded-lg"
              style={{
                background: "var(--color-well)",
                border: "1px solid var(--color-rule)",
              }}
            >
              <table className="studio-table text-sm">
                <thead>
                  <tr>
                    <th className="w-10">Pick</th>
                    <th className="w-12">#</th>
                    <th>Title</th>
                    <th className="text-right">Length</th>
                  </tr>
                </thead>
                <tbody>
                  {probe.entries.map((entry) => {
                    const checked = selectedEntryIds.has(entry.id);
                    return (
                      <tr key={entry.id}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`Select ${entry.title}`}
                            checked={checked}
                            onChange={() => {
                              setSelectedEntryIds((prev) => {
                                const next = new Set(prev);
                                if (next.has(entry.id)) next.delete(entry.id);
                                else next.add(entry.id);
                                return next;
                              });
                            }}
                            style={{ accentColor: "var(--color-accent)" }}
                          />
                        </td>
                        <td className="studio-mono text-xs" style={{ color: "var(--color-muted)" }}>
                          {String(entry.index).padStart(2, "0")}
                        </td>
                        <td className="max-w-[260px] truncate">{entry.title}</td>
                        <td
                          className="text-right studio-mono text-xs"
                          style={{ color: "var(--color-muted)" }}
                        >
                          {formatDuration(entry.duration_seconds)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}

        <div className="studio-tab-bar" role="tablist" aria-label="Workbench configuration tabs">
          {(
            [
              { id: "video", label: "Video", icon: Film },
              { id: "audio", label: "Audio Only", icon: Headphones },
              { id: "clip", label: "Clip Range", icon: Scissors },
              { id: "organize", label: "Organize & Tags", icon: Tag },
            ] as const
          ).map((tab, idx) => {
            const Icon = tab.icon;
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                id={`tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`panel-${tab.id}`}
                className="studio-tab"
                onClick={() => selectTab(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
              >
                <Icon
                  size={16}
                  aria-hidden="true"
                  style={selected ? { color: "var(--color-accent)" } : undefined}
                />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <div className="p-5 sm:p-6 space-y-5">
          {activeTab === "video" ? (
            <div id="panel-video" role="tabpanel" aria-labelledby="tab-video" className="space-y-5">
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">Quality & stream preset</h3>
                  <span className="studio-mono text-xs" style={{ color: "var(--color-muted)" }}>
                    {mode === "audio" ? "Video mode inactive" : `${probe.formats.length} stream(s)`}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <button
                    type="button"
                    className="studio-option-tile"
                    aria-pressed={!selectedFormatId && qualityPreset === "best"}
                    onClick={() => {
                      setSelectedFormatId("");
                      setQualityPreset("best");
                    }}
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 whitespace-nowrap">
                        <span className="font-bold text-sm">Best Available</span>
                        <span
                          className="studio-mono px-2 py-0.5 rounded text-[10px] font-semibold"
                          style={{
                            background: "var(--color-accent-soft)",
                            color: "var(--color-accent-text)",
                          }}
                        >
                          Recommended
                        </span>
                      </div>
                      <p className="studio-mono text-xs truncate" style={{ color: "var(--color-muted)" }}>
                        Auto video + audio
                      </p>
                    </div>
                    {!selectedFormatId && qualityPreset === "best" ? (
                      <CheckCircle2 size={18} aria-hidden="true" style={{ color: "var(--color-accent)" }} className="shrink-0" />
                    ) : (
                      <Circle size={18} aria-hidden="true" style={{ color: "var(--color-muted-2)" }} className="shrink-0" />
                    )}
                  </button>

                  {videoQualityCards.map((fmt) => {
                    const selected = selectedFormatId === fmt.format_id;
                    const resLabel = fmt.height ? `${fmt.height}p` : fmt.resolution || "Video";
                    return (
                      <button
                        key={fmt.format_id}
                        type="button"
                        className="studio-option-tile"
                        aria-pressed={selected}
                        onClick={() => {
                          setSelectedFormatId(fmt.format_id);
                          if (fmt.height && [2160, 1440, 1080, 720, 480].includes(fmt.height)) {
                            setQualityPreset(`${fmt.height}p`);
                          }
                        }}
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-sm">{resLabel}</span>
                            {fmt.fps && fmt.fps > 30 ? (
                              <span className="studio-mono text-xs" style={{ color: "var(--color-muted)" }}>
                                {Math.round(fmt.fps)} fps
                              </span>
                            ) : null}
                          </div>
                          <p className="studio-mono text-xs truncate" style={{ color: "var(--color-muted)" }}>
                            {friendlyCodec(fmt.vcodec, fmt.kind)} / {formatSizeOrBitrate(fmt)}
                          </p>
                        </div>
                        {selected ? (
                          <CheckCircle2 size={18} aria-hidden="true" style={{ color: "var(--color-accent)" }} className="shrink-0" />
                        ) : (
                          <Circle size={18} aria-hidden="true" style={{ color: "var(--color-muted-2)" }} className="shrink-0" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div
                className="pt-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                style={{ borderTop: "1px solid var(--color-rule-2)" }}
              >
                <div>
                  <span className="text-sm font-semibold block">Output container</span>
                  <span className="text-xs" style={{ color: "var(--color-muted)" }}>
                    Remuxes losslessly when compatible
                  </span>
                </div>
                <div className="flex items-center gap-2" role="group" aria-label="Video container">
                  {VIDEO_CONTAINERS.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="studio-container-pill"
                      aria-pressed={container === item.id}
                      onClick={() => setContainer(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              {selectableFormats.length > 0 ? (
                <details className="pt-1">
                  <summary className="cursor-pointer text-xs studio-mono" style={{ color: "var(--color-muted)" }}>
                    Advanced stream ID override ({selectableFormats.length} tracks)
                  </summary>
                  <div className="mt-2.5 grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="format-id-select" className="studio-label">
                        Exact stream track
                      </label>
                      <select
                        id="format-id-select"
                        className="studio-select studio-mono"
                        value={selectedFormatId}
                        onChange={(e) => setSelectedFormatId(e.target.value)}
                      >
                        <option value="">Auto match ({qualityPreset})</option>
                        {selectableFormats.map((fmt) => (
                          <option key={fmt.format_id} value={fmt.format_id}>
                            {fmt.label} ({fmt.format_id})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="quality-select" className="studio-label">
                        Resolution ceiling
                      </label>
                      <select
                        id="quality-select"
                        className="studio-select studio-mono"
                        value={qualityPreset}
                        onChange={(e) => setQualityPreset(e.target.value)}
                        disabled={Boolean(selectedFormatId)}
                      >
                        <option value="best">Best available</option>
                        <option value="2160p">2160p (4K)</option>
                        <option value="1440p">1440p</option>
                        <option value="1080p">1080p</option>
                        <option value="720p">720p</option>
                        <option value="480p">480p</option>
                      </select>
                    </div>
                  </div>
                </details>
              ) : null}
            </div>
          ) : null}

          {activeTab === "audio" ? (
            <div id="panel-audio" role="tabpanel" aria-labelledby="tab-audio" className="space-y-5">
              <div className="space-y-3">
                <h3 className="text-sm font-semibold">Audio container</h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  {AUDIO_FORMATS.map((fmt) => {
                    const selected = container === fmt.id;
                    return (
                      <button
                        key={fmt.id}
                        type="button"
                        className="studio-option-tile"
                        aria-pressed={selected}
                        onClick={() => setContainer(fmt.id)}
                      >
                        <div className="space-y-0.5">
                          <span className="font-bold text-sm block">{fmt.label}</span>
                          <span className="studio-mono text-xs" style={{ color: "var(--color-muted)" }}>
                            {fmt.subtitle}
                          </span>
                        </div>
                        {selected ? (
                          <CheckCircle2 size={16} aria-hidden="true" style={{ color: "var(--color-accent)" }} />
                        ) : (
                          <Circle size={16} aria-hidden="true" style={{ color: "var(--color-muted-2)" }} />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div
                className="pt-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                style={{ borderTop: "1px solid var(--color-rule-2)" }}
              >
                <div>
                  <span className="text-sm font-semibold block">Target bitrate</span>
                  <span className="text-xs" style={{ color: "var(--color-muted)" }}>
                    {activeAudioSpec?.lossless
                      ? "Lossless containers ignore bitrate compression"
                      : "Higher kbps preserves crisp high-frequency detail"}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2" role="group" aria-label="Audio bitrate">
                  {BITRATES.map((rate) => (
                    <button
                      key={rate}
                      type="button"
                      disabled={Boolean(activeAudioSpec?.lossless)}
                      className="studio-container-pill"
                      aria-pressed={audioBitrate === rate}
                      onClick={() => setAudioBitrate(rate)}
                    >
                      {rate}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : null}

          {activeTab === "clip" ? (
            <div id="panel-clip" role="tabpanel" aria-labelledby="tab-clip" className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">Optional time-range clip & captions</h3>
                {probe.duration_seconds ? (
                  <span className="studio-mono text-xs" style={{ color: "var(--color-muted)" }}>
                    Full length: {formatDuration(probe.duration_seconds)}
                  </span>
                ) : null}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="clip-start-input" className="studio-label">
                    Start timestamp (SS, MM:SS, or HH:MM:SS)
                  </label>
                  <input
                    id="clip-start-input"
                    type="text"
                    className="studio-input studio-mono"
                    placeholder="00:00"
                    value={clipStart}
                    onChange={(e) => setClipStart(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="clip-end-input" className="studio-label">
                    End timestamp (optional)
                  </label>
                  <input
                    id="clip-end-input"
                    type="text"
                    className="studio-input studio-mono"
                    placeholder="01:30"
                    value={clipEnd}
                    onChange={(e) => setClipEnd(e.target.value)}
                  />
                </div>
              </div>

              <label className="studio-well flex items-center justify-between gap-3 cursor-pointer">
                <div className="space-y-0.5">
                  <span className="text-sm font-semibold block">Fetch English subtitles</span>
                  <span className="text-xs" style={{ color: "var(--color-muted)" }}>
                    Downloads available English caption tracks alongside the video
                  </span>
                </div>
                <input
                  type="checkbox"
                  checked={embedSubtitles}
                  onChange={(e) => setEmbedSubtitles(e.target.checked)}
                  style={{ accentColor: "var(--color-accent)", width: 18, height: 18 }}
                />
              </label>
            </div>
          ) : null}

          {activeTab === "organize" ? (
            <div id="panel-organize" role="tabpanel" aria-labelledby="tab-organize" className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="text-sm font-semibold">Metadata tags & folder organization</h3>
                <div className="flex flex-wrap gap-4 text-sm">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={embedMetadata}
                      onChange={(e) => setEmbedMetadata(e.target.checked)}
                      style={{ accentColor: "var(--color-accent)" }}
                    />
                    <span>Embed tags</span>
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={embedThumbnail}
                      onChange={(e) => setEmbedThumbnail(e.target.checked)}
                      disabled={!embedMetadata}
                      style={{ accentColor: "var(--color-accent)" }}
                    />
                    <span>Embed cover art</span>
                  </label>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {!isPlaylist ? (
                  <div className="sm:col-span-2">
                    <label htmlFor="meta-title-input" className="studio-label">
                      Title
                    </label>
                    <input
                      id="meta-title-input"
                      type="text"
                      className="studio-input"
                      value={customTitle}
                      onChange={(e) => setCustomTitle(e.target.value)}
                    />
                  </div>
                ) : null}

                <div>
                  <label htmlFor="meta-artist-input" className="studio-label">
                    Artist or creator
                  </label>
                  <input
                    id="meta-artist-input"
                    type="text"
                    className="studio-input"
                    value={customArtist}
                    onChange={(e) => setCustomArtist(e.target.value)}
                  />
                </div>

                <div>
                  <label htmlFor="meta-album-input" className="studio-label">
                    Album or collection
                  </label>
                  <input
                    id="meta-album-input"
                    type="text"
                    className="studio-input"
                    value={customAlbum}
                    onChange={(e) => setCustomAlbum(e.target.value)}
                  />
                </div>

                <div>
                  <label htmlFor="meta-year-input" className="studio-label">
                    Year
                  </label>
                  <input
                    id="meta-year-input"
                    type="text"
                    className="studio-input studio-mono"
                    value={customYear}
                    onChange={(e) => setCustomYear(e.target.value)}
                  />
                </div>

                <div>
                  <label htmlFor="meta-genre-input" className="studio-label">
                    Genre
                  </label>
                  <input
                    id="meta-genre-input"
                    type="text"
                    className="studio-input"
                    value={customGenre}
                    onChange={(e) => setCustomGenre(e.target.value)}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="folder-preset-select" className="studio-label">
                    Folder template
                  </label>
                  <select
                    id="folder-preset-select"
                    className="studio-select"
                    value={folderPreset}
                    onChange={(e) => setFolderPreset(e.target.value)}
                  >
                    {FOLDER_PRESETS.map((preset) => (
                      <option key={preset.id} value={preset.id}>
                        {preset.label}
                      </option>
                    ))}
                    <option value="custom">Custom path template</option>
                  </select>
                </div>

                {folderPreset === "custom" ? (
                  <div>
                    <label htmlFor="custom-template-input" className="studio-label">
                      Custom pattern
                    </label>
                    <input
                      id="custom-template-input"
                      type="text"
                      className="studio-input studio-mono"
                      value={customTemplate}
                      onChange={(e) => setCustomTemplate(e.target.value)}
                      placeholder="{uploader}/{album}/{index} - {title}"
                    />
                  </div>
                ) : null}
              </div>

              <div className="studio-well space-y-1">
                <div className="flex items-center gap-2 text-xs" style={{ color: "var(--color-muted)" }}>
                  <FolderTree size={14} aria-hidden="true" style={{ color: "var(--color-accent)" }} />
                  <span>Visual output path preview</span>
                </div>
                <p className="text-sm studio-mono break-all" style={{ color: "var(--color-ink)" }}>
                  {previewPath}
                </p>
              </div>
            </div>
          ) : null}

          {submitError ? (
            <p role="alert" className="text-sm" style={{ color: "var(--color-error)" }}>
              {submitError}
            </p>
          ) : null}
        </div>

        <div
          className="px-5 sm:px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
          style={{
            background: "var(--color-well)",
            borderTop: "1px solid var(--color-rule)",
          }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <Sparkles size={16} aria-hidden="true" className="shrink-0" style={{ color: "var(--color-success)" }} />
            <span className="studio-mono text-xs sm:text-sm truncate" style={{ color: "var(--color-ink-2)" }}>
              {isPlaylist
                ? `${selectedPlaylistItems.length} track(s) -> ${container.toUpperCase()} ZIP`
                : `Output: ${previewPath}`}
              {clipStart || clipEnd
                ? ` (${clipStart || "0:00"} - ${clipEnd || "end"})`
                : ""}
            </span>
          </div>

          <button
            type="submit"
            disabled={isSubmitting || (isPlaylist && selectedPlaylistItems.length === 0)}
            className="studio-btn studio-btn-primary shrink-0"
          >
            <ArrowDownToLine size={16} aria-hidden="true" />
            <span>
              {isSubmitting
                ? "Starting..."
                : isPlaylist
                  ? `Download ${selectedPlaylistItems.length} item(s)`
                  : "Start Download"}
            </span>
          </button>
        </div>
      </form>
    </section>
  );
}
