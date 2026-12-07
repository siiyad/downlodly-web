"use client";

import { ArrowDownToLine, FolderTree, Scissors, Tag } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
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
  ProbeResponse,
} from "@/lib/types";

interface StreamWorkbenchProps {
  apiBaseUrl: string;
  probe: ProbeResponse | null;
  isProbing: boolean;
  isSubmitting: boolean;
  submitError: string | null;
  onStartTransfer: (payload: CreateJobRequest) => Promise<void>;
}

const VIDEO_CONTAINERS: ContainerFormat[] = ["mp4", "mkv", "webm"];
const AUDIO_CONTAINERS: ContainerFormat[] = ["mp3", "m4a", "flac", "opus", "wav"];

export function StreamWorkbench({
  apiBaseUrl,
  probe,
  isProbing,
  isSubmitting,
  submitError,
  onStartTransfer,
}: StreamWorkbenchProps) {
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

  function handleModeChange(nextMode: JobMode) {
    setMode(nextMode);
    setSelectedFormatId("");
    if (nextMode === "audio") {
      if (!AUDIO_CONTAINERS.includes(container)) setContainer("mp3");
    } else if (!VIDEO_CONTAINERS.includes(container)) {
      setContainer("mp4");
    }
  }

  const effectiveTemplate = folderPreset === "custom" ? customTemplate : folderPreset;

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
      <section className="rim-well" aria-busy="true" aria-label="Inspecting media stream">
        <div className="grid grid-cols-1 sm:grid-cols-[200px_minmax(0,1fr)] gap-4">
          <div className="rim-skeleton aspect-video w-full" />
          <div className="space-y-3">
            <div className="rim-skeleton h-6 w-3/4" />
            <div className="rim-skeleton h-4 w-1/2" />
            <div className="rim-skeleton h-10 w-full" />
          </div>
        </div>
      </section>
    );
  }

  if (!probe) {
    return (
      <section className="rim-well" aria-labelledby="workbench-empty-heading">
        <h2 id="workbench-empty-heading" className="text-lg font-medium mb-2">
          Stream inspector and organizer
        </h2>
        <p className="text-sm mb-5" style={{ color: "var(--color-muted)" }}>
          Inspect a URL above to preview detected streams, choose conversion presets, customize metadata tags, and map your output folder hierarchy.
        </p>

        <dl className="rim-rule-top grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-4 text-sm">
          <div>
            <dt className="font-medium" style={{ color: "var(--color-ink)" }}>
              HLS and public streams
            </dt>
            <dd className="mt-1" style={{ color: "var(--color-muted)" }}>
              Remuxes .m3u8 segments and public video streams to MP4, MKV, or WebM with zero terminal flags.
            </dd>
          </div>
          <div>
            <dt className="font-medium" style={{ color: "var(--color-ink)" }}>
              Audio extraction and tagging
            </dt>
            <dd className="mt-1" style={{ color: "var(--color-muted)" }}>
              Transcodes to MP3, M4A, FLAC, Opus, or WAV with embedded ID3/MP4 tags and cover artwork.
            </dd>
          </div>
          <div>
            <dt className="font-medium" style={{ color: "var(--color-ink)" }}>
              Time-range clipping
            </dt>
            <dd className="mt-1" style={{ color: "var(--color-muted)" }}>
              Extract exact start and end segments cleanly via FFmpeg without saving unneeded footage.
            </dd>
          </div>
          <div>
            <dt className="font-medium" style={{ color: "var(--color-ink)" }}>
              Structured folder templates
            </dt>
            <dd className="mt-1" style={{ color: "var(--color-muted)" }}>
              Organize single files or multi-track collections into Creator/Album/Track trees as a ZIP or local folder.
            </dd>
          </div>
        </dl>
      </section>
    );
  }

  const availableContainers = mode === "audio" ? AUDIO_CONTAINERS : VIDEO_CONTAINERS;
  const selectableFormats = probe.formats.filter((f) =>
    mode === "audio" ? f.kind === "audio_only" : f.kind !== "audio_only",
  );
  const selectedPlaylistItems = probe.entries.filter((e) => selectedEntryIds.has(e.id));
  const isPlaylist = probe.entries.length > 0;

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
    <section className="rim-well" aria-labelledby="workbench-title">
      <div className="grid grid-cols-1 sm:grid-cols-[200px_minmax(0,1fr)] gap-5 items-start">
        <div
          className="rim-ticks aspect-video w-full flex items-center justify-center overflow-hidden"
          style={{
            background: "var(--color-paper-3)",
            border: "1px solid var(--color-rule)",
          }}
        >
          {probe.thumbnail_url ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={getThumbnailProxyUrl(apiBaseUrl, probe.thumbnail_url)}
              alt=""
              className="w-full h-full object-cover"
            />
          ) : (
            <span className="text-xs rim-measure" style={{ color: "var(--color-muted)" }}>
              {probe.source_type.toUpperCase()}
            </span>
          )}
        </div>

        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 mb-1.5 text-xs">
            <span
              className="px-2 py-0.5 rim-measure"
              style={{
                background: "var(--color-paper-3)",
                border: "1px solid var(--color-rule-2)",
                color: "var(--color-accent-2)",
              }}
            >
              {probe.source_type === "hls"
                ? "HLS m3u8"
                : probe.source_type === "playlist"
                  ? `Playlist (${probe.entries.length})`
                  : "Direct stream"}
            </span>
            <span style={{ color: "var(--color-muted)" }}>{probe.extractor}</span>
            {probe.is_live ? (
              <span style={{ color: "var(--color-accent)" }}>Live feed</span>
            ) : null}
          </div>

          <h2 id="workbench-title" className="text-lg font-medium break-words">
            {probe.title}
          </h2>

          <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-sm" style={{ color: "var(--color-muted)" }}>
            <div className="flex gap-1.5">
              <dt>Source</dt>
              <dd style={{ color: "var(--color-ink-2)" }}>{probe.uploader}</dd>
            </div>
            <div className="flex gap-1.5">
              <dt>Duration</dt>
              <dd className="rim-measure" style={{ color: "var(--color-ink-2)" }}>
                {formatDuration(probe.duration_seconds)}
              </dd>
            </div>
            <div className="flex gap-1.5">
              <dt>Streams</dt>
              <dd className="rim-measure" style={{ color: "var(--color-ink-2)" }}>
                {probe.formats.length}
              </dd>
            </div>
          </dl>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="mt-6 space-y-6">
        {isPlaylist ? (
          <div className="rim-rule-top">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <span className="text-sm font-medium">
                Collection items ({selectedPlaylistItems.length} of {probe.entries.length} selected)
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  className="rim-btn rim-btn-sm"
                  onClick={() => setSelectedEntryIds(new Set(probe.entries.map((e) => e.id)))}
                >
                  Select all
                </button>
                <button
                  type="button"
                  className="rim-btn rim-btn-sm"
                  onClick={() => setSelectedEntryIds(new Set())}
                >
                  Clear
                </button>
              </div>
            </div>

            <div
              className="max-h-52 overflow-y-auto"
              style={{
                background: "var(--color-paper-3)",
                border: "1px solid var(--color-rule-2)",
              }}
            >
              <table className="rim-table text-sm">
                <thead>
                  <tr>
                    <th className="pl-3 w-10">Pick</th>
                    <th className="w-12">#</th>
                    <th>Title</th>
                    <th className="pr-3 text-right">Length</th>
                  </tr>
                </thead>
                <tbody>
                  {probe.entries.map((entry) => {
                    const checked = selectedEntryIds.has(entry.id);
                    return (
                      <tr key={entry.id}>
                        <td className="pl-3">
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
                        <td className="rim-measure" style={{ color: "var(--color-muted)" }}>
                          {String(entry.index).padStart(2, "0")}
                        </td>
                        <td className="max-w-[260px] truncate">{entry.title}</td>
                        <td
                          className="pr-3 text-right rim-measure"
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

        <div className="rim-rule-top space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-sm font-medium">Extraction mode</span>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Extraction mode">
              {(
                [
                  { id: "video", label: "Video + Audio" },
                  { id: "audio", label: "Audio Extract" },
                  { id: "hls_remux", label: "HLS Remux" },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={mode === item.id}
                  className="rim-tab"
                  onClick={() => handleModeChange(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
            <div>
              <label htmlFor="container-select" className="rim-label">
                Output container
              </label>
              <select
                id="container-select"
                className="rim-select rim-measure"
                value={container}
                onChange={(e) => setContainer(e.target.value as ContainerFormat)}
              >
                {availableContainers.map((ext) => (
                  <option key={ext} value={ext}>
                    {ext.toUpperCase()}
                  </option>
                ))}
              </select>
            </div>

            {mode === "audio" ? (
              <div>
                <label htmlFor="bitrate-select" className="rim-label">
                  Audio bitrate
                </label>
                <select
                  id="bitrate-select"
                  className="rim-select rim-measure"
                  value={audioBitrate}
                  onChange={(e) =>
                    setAudioBitrate(e.target.value as "320k" | "256k" | "192k" | "128k")
                  }
                >
                  <option value="320k">320 kbps</option>
                  <option value="256k">256 kbps</option>
                  <option value="192k">192 kbps</option>
                  <option value="128k">128 kbps</option>
                </select>
              </div>
            ) : (
              <div>
                <label htmlFor="quality-select" className="rim-label">
                  Quality ceiling
                </label>
                <select
                  id="quality-select"
                  className="rim-select rim-measure"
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
            )}

            <div>
              <label htmlFor="format-id-select" className="rim-label">
                Stream override
              </label>
              <select
                id="format-id-select"
                className="rim-select"
                value={selectedFormatId}
                onChange={(e) => setSelectedFormatId(e.target.value)}
              >
                <option value="">Auto select best match</option>
                {selectableFormats.map((fmt) => (
                  <option key={fmt.format_id} value={fmt.format_id}>
                    {fmt.label}
                    {fmt.filesize_bytes ? ` (${formatBytes(fmt.filesize_bytes)})` : ""}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <details className="pt-1">
            <summary
              className="cursor-pointer text-sm inline-flex items-center gap-2"
              style={{ color: "var(--color-ink-2)" }}
            >
              <Scissors size={14} aria-hidden="true" />
              <span>Optional segment trim and subtitles</span>
            </summary>
            <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <div>
                <label htmlFor="clip-start-input" className="rim-label">
                  Start time
                </label>
                <input
                  id="clip-start-input"
                  type="text"
                  className="rim-input rim-measure"
                  placeholder="00:00"
                  value={clipStart}
                  onChange={(e) => setClipStart(e.target.value)}
                />
              </div>
              <div>
                <label htmlFor="clip-end-input" className="rim-label">
                  End time
                </label>
                <input
                  id="clip-end-input"
                  type="text"
                  className="rim-input rim-measure"
                  placeholder="01:30"
                  value={clipEnd}
                  onChange={(e) => setClipEnd(e.target.value)}
                />
              </div>
              <label className="flex items-center gap-2 min-h-[40px] text-sm cursor-pointer">
                <input
                  type="checkbox"
                  checked={embedSubtitles}
                  onChange={(e) => setEmbedSubtitles(e.target.checked)}
                  style={{ accentColor: "var(--color-accent)" }}
                />
                <span>Fetch English subtitles</span>
              </label>
            </div>
          </details>
        </div>

        <div className="rim-rule-top space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium inline-flex items-center gap-2">
              <Tag size={14} aria-hidden="true" style={{ color: "var(--color-accent)" }} />
              <span>Metadata and folder organization</span>
            </span>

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
                <label htmlFor="meta-title-input" className="rim-label">
                  Title
                </label>
                <input
                  id="meta-title-input"
                  type="text"
                  className="rim-input"
                  value={customTitle}
                  onChange={(e) => setCustomTitle(e.target.value)}
                />
              </div>
            ) : null}

            <div>
              <label htmlFor="meta-artist-input" className="rim-label">
                Artist or creator
              </label>
              <input
                id="meta-artist-input"
                type="text"
                className="rim-input"
                value={customArtist}
                onChange={(e) => setCustomArtist(e.target.value)}
              />
            </div>

            <div>
              <label htmlFor="meta-album-input" className="rim-label">
                Album or collection
              </label>
              <input
                id="meta-album-input"
                type="text"
                className="rim-input"
                value={customAlbum}
                onChange={(e) => setCustomAlbum(e.target.value)}
              />
            </div>

            <div>
              <label htmlFor="meta-year-input" className="rim-label">
                Year
              </label>
              <input
                id="meta-year-input"
                type="text"
                className="rim-input rim-measure"
                value={customYear}
                onChange={(e) => setCustomYear(e.target.value)}
              />
            </div>

            <div>
              <label htmlFor="meta-genre-input" className="rim-label">
                Genre
              </label>
              <input
                id="meta-genre-input"
                type="text"
                className="rim-input"
                value={customGenre}
                onChange={(e) => setCustomGenre(e.target.value)}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="folder-preset-select" className="rim-label">
                Folder template
              </label>
              <select
                id="folder-preset-select"
                className="rim-select"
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
                <label htmlFor="custom-template-input" className="rim-label">
                  Custom pattern
                </label>
                <input
                  id="custom-template-input"
                  type="text"
                  className="rim-input rim-measure"
                  value={customTemplate}
                  onChange={(e) => setCustomTemplate(e.target.value)}
                  placeholder="{uploader}/{album}/{index} - {title}"
                />
              </div>
            ) : null}
          </div>

          <div className="rim-well-sunken">
            <div className="flex items-center gap-2 text-xs mb-1" style={{ color: "var(--color-muted)" }}>
              <FolderTree size={14} aria-hidden="true" />
              <span>Resolved output path preview</span>
            </div>
            <p className="text-sm rim-measure break-all" style={{ color: "var(--color-ink)" }}>
              {previewPath}
            </p>
          </div>
        </div>

        {submitError ? (
          <p role="alert" className="text-sm" style={{ color: "var(--color-error)" }}>
            {submitError}
          </p>
        ) : null}

        <div className="rim-rule-top flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm" style={{ color: "var(--color-muted)" }}>
            {isPlaylist
              ? `Exports ${selectedPlaylistItems.length} organized file(s) as a ZIP bundle.`
              : `Outputs ${container.toUpperCase()} ready for browser download.`}
          </span>

          <button
            type="submit"
            disabled={isSubmitting || (isPlaylist && selectedPlaylistItems.length === 0)}
            className="rim-btn rim-btn-primary"
          >
            <ArrowDownToLine size={16} aria-hidden="true" />
            <span>
              {isSubmitting
                ? "Queueing..."
                : isPlaylist
                  ? `Queue ${selectedPlaylistItems.length} item(s)`
                  : "Start transfer"}
            </span>
          </button>
        </div>
      </form>
    </section>
  );
}
