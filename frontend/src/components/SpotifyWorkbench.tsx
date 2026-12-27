"use client";

import {
  Archive,
  ArrowDownToLine,
  Check,
  ChevronDown,
  Disc3,
  Headphones,
  Loader2,
  Music2,
  Pause,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Tag,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { AuthenticatedThumb } from "@/components/AuthenticatedThumb";
import {
  getSpotifyPreviewProxyUrl,
  isHelperMode,
  searchSpotifyMatches,
} from "@/lib/api";
import { formatDuration } from "@/lib/formatters";
import { getHelperAuthHeaders } from "@/lib/helper-config";
import type {
  BatchItemInput,
  ContainerFormat,
  CreateJobRequest,
  SpotifyCandidate,
  SpotifyProbeInfo,
  SpotifyTrackInfo,
} from "@/lib/types";

interface SpotifyWorkbenchProps {
  spotify: SpotifyProbeInfo;
  isSubmitting: boolean;
  submitError: string | null;
  onStartTransfer: (payload: CreateJobRequest) => Promise<void>;
}

const AUDIO_FORMATS: ReadonlyArray<{
  id: ContainerFormat;
  label: string;
  lossless?: boolean;
}> = [
  { id: "mp3", label: "MP3" },
  { id: "m4a", label: "M4A" },
  { id: "flac", label: "FLAC", lossless: true },
  { id: "opus", label: "OPUS" },
  { id: "wav", label: "WAV", lossless: true },
];

const BITRATES: ReadonlyArray<"320k" | "256k" | "192k" | "128k"> = [
  "320k",
  "256k",
  "192k",
  "128k",
];

type TrackMatchStatus = "idle" | "matching" | "matched" | "empty" | "error";

interface TrackMatchState {
  status: TrackMatchStatus;
  candidates: SpotifyCandidate[];
  selectedId: string | null;
  query: string;
  error?: string;
}

function SpotifyMark({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="10.5" fill="#1DB954" />
      <path
        d="M7.3 9.75C10.5 8.85 14.2 9.05 17.05 10.65"
        stroke="#FFFFFF"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
      <path
        d="M8.1 12.8C10.75 12.05 13.75 12.22 16.15 13.6"
        stroke="#FFFFFF"
        strokeWidth="1.65"
        strokeLinecap="round"
      />
      <path
        d="M8.9 15.65C11.05 15.05 13.4 15.18 15.3 16.3"
        stroke="#FFFFFF"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
    </svg>
  );
}

function confidenceTone(score: number): string {
  if (score >= 75) {
    return "bg-[#f0fdf4] text-[#15803d] border-[#bbf7d0]";
  }
  if (score >= 50) {
    return "bg-[#fffbeb] text-[#b45309] border-[#fde68a]";
  }
  return "bg-[#f8fafc] text-[#475569] border-[#e2e8f0]";
}

function formatDiff(diff: number | null): string | null {
  if (diff === null || !Number.isFinite(diff)) return null;
  const rounded = Math.round(diff);
  if (rounded === 0) return "Exact length";
  return `${rounded > 0 ? "+" : ""}${rounded}s`;
}

function buildInitialTrackMap(tracks: SpotifyTrackInfo[]): Record<string, TrackMatchState> {
  const map: Record<string, TrackMatchState> = {};
  for (const t of tracks) {
    const hasInitial = t.candidates.length > 0;
    map[t.id] = {
      status: hasInitial ? "matched" : "idle",
      candidates: t.candidates,
      selectedId: hasInitial ? t.candidates[0].id : null,
      query: "",
    };
  }
  return map;
}

export function SpotifyWorkbench({
  spotify,
  isSubmitting,
  submitError,
  onStartTransfer,
}: SpotifyWorkbenchProps) {
  const isSingleTrack = spotify.kind === "track" && spotify.tracks.length === 1;
  const primaryTrack = spotify.tracks[0];
  const helperMode = isHelperMode();

  const [container, setContainer] = useState<ContainerFormat>("mp3");
  const [audioBitrate, setAudioBitrate] = useState<"320k" | "256k" | "192k" | "128k">("320k");
  const [embedMetadata, setEmbedMetadata] = useState(true);
  const [tagsOpen, setTagsOpen] = useState(false);

  const [customTitle, setCustomTitle] = useState(primaryTrack?.title ?? spotify.title);
  const [customArtist, setCustomArtist] = useState(primaryTrack?.artist ?? spotify.subtitle);
  const [customAlbum, setCustomAlbum] = useState(primaryTrack?.album ?? spotify.title);
  const [customYear, setCustomYear] = useState(primaryTrack?.year ?? spotify.year);
  const [customGenre, setCustomGenre] = useState("Music");

  const [trackMatches, setTrackMatches] = useState<Record<string, TrackMatchState>>(() =>
    buildInitialTrackMap(spotify.tracks),
  );
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(spotify.tracks.map((t) => t.id)),
  );
  const [expandedTrackId, setExpandedTrackId] = useState<string | null>(
    isSingleTrack && primaryTrack && primaryTrack.candidates.length === 0
      ? primaryTrack.id
      : null,
  );
  const [queryInputs, setQueryInputs] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const t of spotify.tracks) {
      out[t.id] = `${t.artist.split(",")[0]?.trim() || ""} ${t.title}`.trim();
    }
    return out;
  });

  const [isBatchMatching, setIsBatchMatching] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  // Real 30-second public Spotify audio preview player (proxied as Blob for strict CSP).
  const [playingTrackId, setPlayingTrackId] = useState<string | null>(null);
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null);
  const [previewProgress, setPreviewProgress] = useState(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const previewBlobUrlsRef = useRef<Map<string, string>>(new Map());
  const batchAbortRef = useRef<AbortController | null>(null);

  const stopPreview = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
    }
    setPlayingTrackId(null);
    setPreviewLoadingId(null);
    setPreviewProgress(0);
  }, []);

  useEffect(() => {
    const blobCache = previewBlobUrlsRef.current;
    return () => {
      batchAbortRef.current?.abort();
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
      for (const blobUrl of blobCache.values()) {
        URL.revokeObjectURL(blobUrl);
      }
      blobCache.clear();
    };
  }, []);

  async function handleTogglePreview(track: SpotifyTrackInfo) {
    if (!track.preview_url) return;
    if (playingTrackId === track.id) {
      stopPreview();
      return;
    }
    stopPreview();
    setPreviewLoadingId(track.id);
    setLocalError(null);

    try {
      let srcUrl = previewBlobUrlsRef.current.get(track.id);
      if (!srcUrl) {
        const res = await fetch(getSpotifyPreviewProxyUrl(track.preview_url), {
          method: "GET",
          headers: helperMode ? getHelperAuthHeaders() : undefined,
        });
        if (!res.ok) {
          throw new Error("Preview unavailable for this track.");
        }
        const blob = await res.blob();
        srcUrl = URL.createObjectURL(blob);
        previewBlobUrlsRef.current.set(track.id, srcUrl);
      }

      const el = audioRef.current ?? new Audio();
      audioRef.current = el;
      el.onended = () => {
        setPlayingTrackId(null);
        setPreviewProgress(0);
      };
      el.ontimeupdate = () => {
        if (el.duration > 0) {
          setPreviewProgress(Math.min(1, el.currentTime / el.duration));
        }
      };
      el.src = srcUrl;
      await el.play();
      setPlayingTrackId(track.id);
    } catch {
      setLocalError("Could not play the 30s preview for this track.");
      stopPreview();
    } finally {
      setPreviewLoadingId(null);
    }
  }

  async function runSingleTrackMatch(
    track: SpotifyTrackInfo,
    customQuery?: string,
    signal?: AbortSignal,
  ): Promise<SpotifyCandidate[]> {
    setTrackMatches((prev) => ({
      ...prev,
      [track.id]: {
        ...(prev[track.id] ?? { candidates: [], selectedId: null, query: "" }),
        status: "matching",
        error: undefined,
      },
    }));

    try {
      const res = await searchSpotifyMatches(
        {
          title: track.title,
          artist: track.artist,
          duration_seconds: track.duration_seconds,
          custom_query: customQuery?.trim() || null,
          limit: 5,
        },
        signal,
      );
      setTrackMatches((prev) => ({
        ...prev,
        [track.id]: {
          status: res.candidates.length > 0 ? "matched" : "empty",
          candidates: res.candidates,
          selectedId: res.candidates[0]?.id ?? null,
          query: res.query,
        },
      }));
      return res.candidates;
    } catch (err) {
      if (signal?.aborted) return [];
      const message =
        err instanceof Error ? err.message : "Could not search open audio sources.";
      setTrackMatches((prev) => ({
        ...prev,
        [track.id]: {
          ...(prev[track.id] ?? { candidates: [], selectedId: null, query: "" }),
          status: "error",
          error: message,
        },
      }));
      return [];
    }
  }

  function handleCustomSearch(e: FormEvent<HTMLFormElement>, track: SpotifyTrackInfo) {
    e.preventDefault();
    const raw = (queryInputs[track.id] ?? "").trim();
    if (!raw) return;
    void runSingleTrackMatch(track, raw);
  }

  const selectedFormatMeta =
    AUDIO_FORMATS.find((f) => f.id === container) ?? AUDIO_FORMATS[0];

  const selectedTracks = useMemo(
    () => spotify.tracks.filter((t) => selectedIds.has(t.id)),
    [spotify.tracks, selectedIds],
  );

  const matchedSelectedTracks = useMemo(() => {
    const out: Array<{ track: SpotifyTrackInfo; candidate: SpotifyCandidate }> = [];
    for (const track of selectedTracks) {
      const state = trackMatches[track.id];
      const chosen = state?.candidates.find((c) => c.id === state.selectedId) ?? state?.candidates[0];
      if (chosen) {
        out.push({ track, candidate: chosen });
      }
    }
    return out;
  }, [selectedTracks, trackMatches]);

  async function matchSelectedAndOptionallyDownload(startDownloadAfter: boolean) {
    const pending = selectedTracks.filter((t) => {
      const st = trackMatches[t.id];
      return !st || (st.status !== "matched" && st.candidates.length === 0);
    });

    setLocalError(null);
    const resolvedMap = new Map<string, SpotifyCandidate>();
    for (const pair of matchedSelectedTracks) {
      resolvedMap.set(pair.track.id, pair.candidate);
    }

    if (pending.length > 0) {
      batchAbortRef.current?.abort();
      const controller = new AbortController();
      batchAbortRef.current = controller;
      setIsBatchMatching(true);
      setBatchProgress({ done: 0, total: pending.length });

      let cursor = 0;
      let done = 0;
      const concurrency = Math.min(2, pending.length);

      const worker = async () => {
        while (!controller.signal.aborted) {
          const idx = cursor++;
          if (idx >= pending.length) return;
          const track = pending[idx];
          const found = await runSingleTrackMatch(track, undefined, controller.signal);
          if (found[0]) {
            resolvedMap.set(track.id, found[0]);
          }
          done += 1;
          setBatchProgress({ done, total: pending.length });
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      setIsBatchMatching(false);
      setBatchProgress(null);
      if (controller.signal.aborted) return;
    }

    if (!startDownloadAfter) return;

    const finalPairs: Array<{ track: SpotifyTrackInfo; candidate: SpotifyCandidate }> = [];
    for (const track of selectedTracks) {
      const chosen = resolvedMap.get(track.id);
      if (chosen) {
        finalPairs.push({ track, candidate: chosen });
      }
    }
    if (finalPairs.length === 0) {
      setLocalError("No open audio matches were found for the selected tracks. Try swapping or searching manually.");
      return;
    }

    await dispatchJob(finalPairs);
  }

  async function dispatchJob(
    pairs: Array<{ track: SpotifyTrackInfo; candidate: SpotifyCandidate }>,
  ) {
    setLocalError(null);
    stopPreview();

    if (pairs.length === 1 && isSingleTrack) {
      const { track, candidate } = pairs[0];
      const payload: CreateJobRequest = {
        url: candidate.url,
        mode: "audio",
        format_id: null,
        quality_preset: "best",
        container,
        audio_bitrate: audioBitrate,
        embed_metadata: embedMetadata,
        embed_thumbnail: embedMetadata,
        embed_subtitles: false,
        organization: {
          folder_template: "flat",
          custom_title: customTitle.trim() || track.title,
          custom_artist: customArtist.trim() || track.artist,
          custom_album: customAlbum.trim() || track.album,
          custom_year: customYear.trim() || track.year || undefined,
          custom_genre: customGenre.trim() || "Music",
          custom_thumbnail_url: embedMetadata ? track.thumbnail_url || undefined : undefined,
        },
      };
      await onStartTransfer(payload);
      return;
    }

    const items: BatchItemInput[] = pairs.map(({ track, candidate }) => ({
      index: track.index,
      url: candidate.url,
      title: track.title,
      artist: track.artist,
      album: track.album || spotify.title,
      year: track.year || spotify.year || undefined,
      genre: customGenre.trim() || "Music",
      thumbnail_url: embedMetadata ? track.thumbnail_url || spotify.thumbnail_url || undefined : undefined,
    }));

    const payload: CreateJobRequest = {
      items,
      mode: "audio",
      format_id: null,
      quality_preset: "best",
      container,
      audio_bitrate: audioBitrate,
      embed_metadata: embedMetadata,
      embed_thumbnail: embedMetadata,
      embed_subtitles: false,
      organization: {
        folder_template: "by_collection",
        custom_album: spotify.title,
        custom_year: spotify.year || undefined,
        custom_genre: customGenre.trim() || "Music",
      },
    };
    await onStartTransfer(payload);
  }

  function renderCandidateList(track: SpotifyTrackInfo) {
    const state = trackMatches[track.id];
    const queryVal = queryInputs[track.id] ?? "";
    const isMatching = state?.status === "matching";

    return (
      <div className="dl-reveal rounded-xl border border-[#e2e8f0] bg-[#f8fafc] p-3 space-y-2.5">
        <form onSubmit={(e) => handleCustomSearch(e, track)} className="flex gap-1.5">
          <div className="flex-1 min-w-0 flex items-center rounded-lg border border-[#e2e8f0] bg-white px-2.5 focus-within:border-[#2563eb] focus-within:ring-2 focus-within:ring-blue-500/15">
            <Search size={14} aria-hidden="true" className="text-[#64748b] shrink-0 mr-2" />
            <input
              id={`spotify-search-${track.id}`}
              name="spotifySearchQuery"
              type="text"
              value={queryVal}
              onChange={(e) =>
                setQueryInputs((prev) => ({ ...prev, [track.id]: e.target.value }))
              }
              aria-label={`Search open audio for ${track.title}`}
              placeholder="Refine search query (e.g. Artist Song audio)"
              className="w-full min-w-0 min-h-[34px] bg-transparent border-0 text-[13px] text-[#0f172a] placeholder:text-[#64748b] outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={isMatching || !queryVal.trim()}
            className="inline-flex items-center justify-center gap-1.5 min-h-[36px] px-3 rounded-lg bg-[#0f172a] hover:bg-[#1e293b] disabled:opacity-50 text-white text-[13px] font-medium transition-colors duration-150 shrink-0 cursor-pointer"
          >
            {isMatching ? (
              <Loader2 size={13} aria-hidden="true" className="animate-spin" />
            ) : (
              <RefreshCw size={13} aria-hidden="true" />
            )}
            <span>Search</span>
          </button>
        </form>

        {state?.status === "error" ? (
          <p className="text-[13px] text-[#b91c1c]">{state.error}</p>
        ) : null}

        {isMatching && (!state || state.candidates.length === 0) ? (
          <div className="py-3 flex items-center justify-center gap-2 text-[13px] text-[#475569]">
            <Loader2 size={14} aria-hidden="true" className="animate-spin text-[#2563eb]" />
            <span>Searching open audio sources…</span>
          </div>
        ) : state && state.candidates.length > 0 ? (
          <div className="space-y-1.5">
            {state.candidates.map((cand) => {
              const active = cand.id === state.selectedId;
              const diffLabel = formatDiff(cand.duration_diff_seconds);
              return (
                <button
                  key={cand.id}
                  type="button"
                  onClick={() =>
                    setTrackMatches((prev) => ({
                      ...prev,
                      [track.id]: { ...prev[track.id], selectedId: cand.id },
                    }))
                  }
                  className={`w-full text-left flex items-center gap-3 p-2 rounded-lg border transition-[border-color,background-color] duration-150 cursor-pointer ${
                    active
                      ? "bg-white border-[#2563eb] ring-1 ring-blue-500/20"
                      : "bg-white/80 hover:bg-white border-[#e2e8f0]"
                  }`}
                >
                  <div className="w-12 aspect-video rounded overflow-hidden bg-[#f1f5f9] shrink-0">
                    {cand.thumbnail_url ? (
                      <AuthenticatedThumb
                        src={cand.thumbnail_url}
                        alt={cand.title}
                        className="w-full h-full object-cover"
                        fallback={
                          <div className="w-full h-full flex items-center justify-center text-[#64748b]">
                            <Music2 size={13} aria-hidden="true" />
                          </div>
                        }
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-[#64748b]">
                        <Music2 size={13} aria-hidden="true" />
                      </div>
                    )}
                  </div>

                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="text-[13px] font-medium text-[#0f172a] truncate">
                      {cand.title}
                    </p>
                    <p className="text-[12px] text-[#475569] truncate tabular-nums">
                      {cand.uploader}
                      {cand.duration_seconds
                        ? ` · ${formatDuration(cand.duration_seconds)}`
                        : ""}
                      {diffLabel ? ` (${diffLabel})` : ""}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <span
                      className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold border tabular-nums ${confidenceTone(
                        cand.score,
                      )}`}
                    >
                      {cand.score}%
                    </span>
                    <span
                      className={`w-5 h-5 rounded-full inline-flex items-center justify-center border ${
                        active
                          ? "bg-[#2563eb] border-[#2563eb] text-white"
                          : "border-[#cbd5e1] bg-white"
                      }`}
                    >
                      {active ? <Check size={12} aria-hidden="true" /> : null}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        ) : (
          <p className="text-[13px] text-[#475569] py-2">
            No candidates yet. Try refining the query above and clicking Search.
          </p>
        )}
      </div>
    );
  }

  function renderFormatControls() {
    return (
      <div className="space-y-3">
        <div className="flex flex-wrap gap-2">
          {AUDIO_FORMATS.map((fmt) => {
            const active = container === fmt.id;
            return (
              <button
                key={fmt.id}
                type="button"
                onClick={() => setContainer(fmt.id)}
                className={`inline-flex items-center gap-1.5 min-h-[36px] px-3.5 rounded-lg text-[13px] font-medium border transition-[background-color,border-color,color] duration-150 cursor-pointer ${
                  active
                    ? "bg-[#eff6ff] border-[#bfdbfe] text-[#1d4ed8]"
                    : "bg-white hover:bg-[#f8fafc] border-[#e2e8f0] text-[#334155]"
                }`}
              >
                <span>{fmt.label}</span>
                {fmt.lossless ? (
                  <span className="text-[11px] font-normal text-[#64748b]">lossless</span>
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          {!selectedFormatMeta.lossless ? (
            <div className="inline-flex flex-wrap items-center gap-1.5">
              <span className="text-[12px] font-medium text-[#475569] mr-1">Quality</span>
              {BITRATES.map((br) => (
                <button
                  key={br}
                  type="button"
                  onClick={() => setAudioBitrate(br)}
                  className={`min-h-[30px] px-2.5 rounded-md text-[12px] font-medium border tabular-nums transition-colors duration-150 cursor-pointer ${
                    audioBitrate === br
                      ? "bg-[#0f172a] border-[#0f172a] text-white"
                      : "bg-white hover:bg-[#f8fafc] border-[#e2e8f0] text-[#334155]"
                  }`}
                >
                  {br}
                </button>
              ))}
            </div>
          ) : (
            <span className="text-[12px] text-[#475569]">
              Lossless container encoded from matched open audio source
            </span>
          )}

          <label className="inline-flex items-center gap-2 text-[13px] text-[#334155] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={embedMetadata}
              onChange={(e) => setEmbedMetadata(e.target.checked)}
              className="w-4 h-4 accent-[#15803d] rounded cursor-pointer"
            />
            <span>Embed Spotify tags &amp; cover art</span>
          </label>
        </div>
      </div>
    );
  }

  // --- SINGLE TRACK VIEW ---
  if (isSingleTrack && primaryTrack) {
    const state = trackMatches[primaryTrack.id];
    const activeCandidate =
      state?.candidates.find((c) => c.id === state.selectedId) ??
      state?.candidates[0] ??
      null;
    const isPreviewing = playingTrackId === primaryTrack.id;
    const isPreviewLoading = previewLoadingId === primaryTrack.id;
    const isPickerOpen = expandedTrackId === primaryTrack.id;
    const canDownload = Boolean(activeCandidate) && !isSubmitting;

    return (
      <section
        aria-labelledby="spotify-track-title"
        className="dl-reveal bg-white border border-[#e2e8f0] rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.04)] overflow-hidden"
      >
        <div className="p-5 sm:p-6 space-y-5">
          {/* Track Hero */}
          <div className="flex flex-col sm:flex-row gap-4 sm:items-center">
            <div className="relative w-28 h-28 sm:w-32 sm:h-32 rounded-xl overflow-hidden bg-[#f1f5f9] border border-[#e2e8f0] shrink-0 group">
              {primaryTrack.thumbnail_url ? (
                <AuthenticatedThumb
                  src={primaryTrack.thumbnail_url}
                  alt={`${primaryTrack.title} cover art`}
                  className="w-full h-full object-cover"
                  fallback={
                    <div className="w-full h-full flex items-center justify-center text-[#64748b]">
                      <Disc3 size={28} aria-hidden="true" />
                    </div>
                  }
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center text-[#64748b]">
                  <Disc3 size={28} aria-hidden="true" />
                </div>
              )}

              {primaryTrack.preview_url ? (
                <button
                  type="button"
                  onClick={() => void handleTogglePreview(primaryTrack)}
                  aria-label={isPreviewing ? "Pause 30s preview" : "Play 30s preview"}
                  className="absolute bottom-2 right-2 w-9 h-9 rounded-full bg-[#1DB954] hover:bg-[#169c46] text-white shadow-md flex items-center justify-center transition-transform duration-150 active:scale-95 cursor-pointer"
                >
                  {isPreviewLoading ? (
                    <Loader2 size={15} aria-hidden="true" className="animate-spin" />
                  ) : isPreviewing ? (
                    <Pause size={15} aria-hidden="true" fill="currentColor" />
                  ) : (
                    <Play size={15} aria-hidden="true" fill="currentColor" className="ml-0.5" />
                  )}
                </button>
              ) : null}
            </div>

            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[12px] font-semibold bg-[#f0fdf4] text-[#15803d] border border-[#bbf7d0]">
                  <SpotifyMark size={13} />
                  <span>Spotify Track</span>
                </span>
                {primaryTrack.is_explicit ? (
                  <span className="px-1.5 py-0.5 rounded text-[11px] font-semibold bg-[#f1f5f9] text-[#475569]">
                    E
                  </span>
                ) : null}
              </div>

              <div>
                <h2
                  id="spotify-track-title"
                  className="text-[20px] sm:text-[22px] font-semibold text-[#0f172a] leading-snug break-words"
                >
                  {customTitle || primaryTrack.title}
                </h2>
                <p className="text-[14px] text-[#334155] mt-0.5 truncate">
                  {customArtist || primaryTrack.artist}
                </p>
                <p className="text-[13px] text-[#64748b] mt-0.5 tabular-nums">
                  {customAlbum || primaryTrack.album}
                  {customYear ? ` · ${customYear}` : ""}
                  {primaryTrack.duration_seconds
                    ? ` · ${formatDuration(primaryTrack.duration_seconds)}`
                    : ""}
                </p>
              </div>

              {isPreviewing ? (
                <div className="flex items-center gap-2.5 pt-0.5">
                  <div className="flex-1 h-1.5 rounded-full bg-[#e2e8f0] overflow-hidden max-w-[200px]">
                    <div
                      className="h-full bg-[#1DB954] rounded-full origin-left transition-transform duration-150"
                      style={{ transform: `scaleX(${previewProgress})` }}
                    />
                  </div>
                  <span className="text-[12px] text-[#15803d] font-medium">30s preview</span>
                </div>
              ) : null}
            </div>
          </div>

          {/* Matched Open Audio Source */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[#0f172a]">
                <Sparkles size={14} aria-hidden="true" className="text-[#15803d]" />
                <span>Matched open audio source</span>
              </div>
              <button
                type="button"
                aria-expanded={isPickerOpen}
                onClick={() =>
                  setExpandedTrackId(isPickerOpen ? null : primaryTrack.id)
                }
                className="inline-flex items-center gap-1 text-[13px] font-medium text-[#2563eb] hover:underline cursor-pointer"
              >
                <span>{isPickerOpen ? "Hide matches" : "Change match / search"}</span>
                <ChevronDown
                  size={14}
                  aria-hidden="true"
                  className={`transition-transform duration-150 ${
                    isPickerOpen ? "rotate-180" : ""
                  }`}
                />
              </button>
            </div>

            {activeCandidate ? (
              <div className="flex items-center gap-3 rounded-xl border border-[#e2e8f0] bg-[#f8fafc] p-3">
                <div className="w-16 aspect-video rounded-lg overflow-hidden bg-[#e2e8f0] shrink-0">
                  {activeCandidate.thumbnail_url ? (
                    <AuthenticatedThumb
                      src={activeCandidate.thumbnail_url}
                      alt={activeCandidate.title}
                      className="w-full h-full object-cover"
                      fallback={
                        <div className="w-full h-full flex items-center justify-center text-[#64748b]">
                          <Headphones size={16} aria-hidden="true" />
                        </div>
                      }
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-[#64748b]">
                      <Headphones size={16} aria-hidden="true" />
                    </div>
                  )}
                </div>

                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-[14px] font-medium text-[#0f172a] truncate">
                    {activeCandidate.title}
                  </p>
                  <p className="text-[12px] text-[#475569] truncate tabular-nums">
                    {activeCandidate.uploader}
                    {activeCandidate.duration_seconds
                      ? ` · ${formatDuration(activeCandidate.duration_seconds)}`
                      : ""}
                    {formatDiff(activeCandidate.duration_diff_seconds)
                      ? ` (${formatDiff(activeCandidate.duration_diff_seconds)})`
                      : ""}
                  </p>
                  {activeCandidate.reasons.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {activeCandidate.reasons.map((reason) => (
                        <span
                          key={reason}
                          className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-white border border-[#e2e8f0] text-[#334155]"
                        >
                          {reason}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>

                <span
                  className={`inline-flex items-center px-2.5 py-1 rounded-full text-[12px] font-semibold border tabular-nums shrink-0 ${confidenceTone(
                    activeCandidate.score,
                  )}`}
                >
                  {activeCandidate.score}% · {activeCandidate.match_label}
                </span>
              </div>
            ) : (
              <div className="rounded-xl border border-[#fde68a] bg-[#fffbeb] px-4 py-3 text-[13px] text-[#92400e]">
                No automatic match was found yet. Use the search box below to pick an open audio source.
              </div>
            )}

            {isPickerOpen ? renderCandidateList(primaryTrack) : null}
          </div>

          <hr className="border-[#e2e8f0]" />

          {/* Audio format & tags */}
          {renderFormatControls()}

          <div>
            <button
              type="button"
              aria-expanded={tagsOpen}
              onClick={() => setTagsOpen((prev) => !prev)}
              className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[#475569] hover:text-[#0f172a] cursor-pointer"
            >
              <Tag size={14} aria-hidden="true" />
              <span>Edit embedded tags</span>
              <ChevronDown
                size={14}
                aria-hidden="true"
                className={`transition-transform duration-150 ${tagsOpen ? "rotate-180" : ""}`}
              />
            </button>

            {tagsOpen ? (
              <div className="dl-reveal mt-3 grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-xl border border-[#e2e8f0] bg-[#f8fafc] p-3.5">
                <label className="space-y-1 text-[12px] font-medium text-[#334155] sm:col-span-2">
                  <span>Title</span>
                  <input
                    type="text"
                    value={customTitle}
                    onChange={(e) => setCustomTitle(e.target.value)}
                    className="w-full min-h-[36px] rounded-lg border border-[#e2e8f0] bg-white px-3 text-[13px] font-normal text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                  />
                </label>
                <label className="space-y-1 text-[12px] font-medium text-[#334155]">
                  <span>Artist</span>
                  <input
                    type="text"
                    value={customArtist}
                    onChange={(e) => setCustomArtist(e.target.value)}
                    className="w-full min-h-[36px] rounded-lg border border-[#e2e8f0] bg-white px-3 text-[13px] font-normal text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                  />
                </label>
                <label className="space-y-1 text-[12px] font-medium text-[#334155]">
                  <span>Album</span>
                  <input
                    type="text"
                    value={customAlbum}
                    onChange={(e) => setCustomAlbum(e.target.value)}
                    className="w-full min-h-[36px] rounded-lg border border-[#e2e8f0] bg-white px-3 text-[13px] font-normal text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                  />
                </label>
                <label className="space-y-1 text-[12px] font-medium text-[#334155]">
                  <span>Year</span>
                  <input
                    type="text"
                    value={customYear}
                    onChange={(e) => setCustomYear(e.target.value)}
                    className="w-full min-h-[36px] rounded-lg border border-[#e2e8f0] bg-white px-3 text-[13px] font-normal text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                  />
                </label>
                <label className="space-y-1 text-[12px] font-medium text-[#334155]">
                  <span>Genre</span>
                  <input
                    type="text"
                    value={customGenre}
                    onChange={(e) => setCustomGenre(e.target.value)}
                    className="w-full min-h-[36px] rounded-lg border border-[#e2e8f0] bg-white px-3 text-[13px] font-normal text-[#0f172a] focus:outline-none focus:border-[#2563eb]"
                  />
                </label>
              </div>
            ) : null}
          </div>

          {localError || submitError ? (
            <p role="alert" className="text-[13px] text-[#b91c1c]">
              {localError || submitError}
            </p>
          ) : null}

          <div className="space-y-2.5">
            <button
              type="button"
              disabled={!canDownload}
              onClick={() =>
                activeCandidate
                  ? void dispatchJob([{ track: primaryTrack, candidate: activeCandidate }])
                  : undefined
              }
              className="w-full inline-flex items-center justify-center gap-2 min-h-[46px] px-5 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 text-white text-[15px] font-semibold transition-colors duration-150 cursor-pointer disabled:cursor-not-allowed active:translate-y-px"
            >
              {isSubmitting ? (
                <>
                  <Loader2 size={16} aria-hidden="true" className="animate-spin" />
                  <span>Starting download…</span>
                </>
              ) : (
                <>
                  <ArrowDownToLine size={17} aria-hidden="true" />
                  <span>
                    Download {container.toUpperCase()}
                    {!selectedFormatMeta.lossless ? ` · ${audioBitrate}` : ""}
                  </span>
                </>
              )}
            </button>

            <p className="text-[12px] text-[#64748b] text-center leading-relaxed">
              {spotify.source_note}
            </p>
          </div>
        </div>
      </section>
    );
  }

  // --- ALBUM / PLAYLIST COLLECTION VIEW ---
  const allSelected = selectedIds.size === spotify.tracks.length && spotify.tracks.length > 0;
  const matchedCount = matchedSelectedTracks.length;
  const missingMatchCount = selectedTracks.length - matchedCount;

  return (
    <section
      aria-labelledby="spotify-collection-title"
      className="dl-reveal bg-white border border-[#e2e8f0] rounded-2xl shadow-[0_1px_3px_rgba(15,23,42,0.04)] overflow-hidden"
    >
      <div className="p-5 sm:p-6 space-y-5">
        {/* Collection Header */}
        <div className="flex flex-col sm:flex-row gap-4 sm:items-center">
          <div className="w-24 h-24 rounded-xl overflow-hidden bg-[#f1f5f9] border border-[#e2e8f0] shrink-0">
            {spotify.thumbnail_url ? (
              <AuthenticatedThumb
                src={spotify.thumbnail_url}
                alt={spotify.title}
                className="w-full h-full object-cover"
                fallback={
                  <div className="w-full h-full flex items-center justify-center text-[#64748b]">
                    <Disc3 size={24} aria-hidden="true" />
                  </div>
                }
              />
            ) : (
              <div className="w-full h-full flex items-center justify-center text-[#64748b]">
                <Disc3 size={24} aria-hidden="true" />
              </div>
            )}
          </div>

          <div className="min-w-0 flex-1 space-y-1.5">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[12px] font-semibold bg-[#f0fdf4] text-[#15803d] border border-[#bbf7d0]">
              <SpotifyMark size={13} />
              <span>{spotify.kind === "album" ? "Spotify Album" : "Spotify Playlist"}</span>
            </span>
            <h2
              id="spotify-collection-title"
              className="text-[20px] font-semibold text-[#0f172a] leading-snug break-words"
            >
              {spotify.title}
            </h2>
            <p className="text-[13px] text-[#475569] tabular-nums">
              {spotify.subtitle}
              {spotify.year ? ` · ${spotify.year}` : ""}
              {` · ${spotify.tracks.length}`}
              {spotify.total_tracks > spotify.tracks.length
                ? ` of ${spotify.total_tracks} tracks (capped at ${spotify.tracks.length})`
                : spotify.tracks.length === 1
                  ? " track"
                  : " tracks"}
            </p>
          </div>
        </div>

        {renderFormatControls()}

        {/* Action Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
          <div className="flex items-center gap-3 text-[13px]">
            <button
              type="button"
              onClick={() =>
                setSelectedIds(
                  allSelected ? new Set() : new Set(spotify.tracks.map((t) => t.id)),
                )
              }
              className="font-medium text-[#2563eb] hover:underline cursor-pointer"
            >
              {allSelected ? "Deselect all" : "Select all"}
            </button>
            <span className="text-[#475569] tabular-nums">
              {selectedTracks.length} selected
              {matchedCount > 0 ? ` · ${matchedCount} matched` : ""}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {missingMatchCount > 0 ? (
              <button
                type="button"
                disabled={isBatchMatching || selectedTracks.length === 0}
                onClick={() => void matchSelectedAndOptionallyDownload(false)}
                className="inline-flex items-center gap-1.5 min-h-[38px] px-3.5 rounded-lg border border-[#e2e8f0] bg-white hover:bg-[#f8fafc] disabled:opacity-50 text-[13px] font-medium text-[#0f172a] transition-colors duration-150 cursor-pointer"
              >
                {isBatchMatching ? (
                  <Loader2 size={14} aria-hidden="true" className="animate-spin text-[#2563eb]" />
                ) : (
                  <Sparkles size={14} aria-hidden="true" className="text-[#15803d]" />
                )}
                <span>Match tracks</span>
              </button>
            ) : null}

            <button
              type="button"
              disabled={isSubmitting || isBatchMatching || selectedTracks.length === 0}
              onClick={() => void matchSelectedAndOptionallyDownload(true)}
              className="inline-flex items-center gap-2 min-h-[38px] px-4 rounded-lg bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-50 text-white text-[13px] font-semibold transition-colors duration-150 cursor-pointer"
            >
              {isSubmitting || isBatchMatching ? (
                <Loader2 size={14} aria-hidden="true" className="animate-spin" />
              ) : (
                <Archive size={14} aria-hidden="true" />
              )}
              <span>
                {missingMatchCount > 0
                  ? `Match & Download ZIP (${selectedTracks.length})`
                  : `Download ZIP (${selectedTracks.length})`}
              </span>
            </button>
          </div>
        </div>

        {/* Live Match Progress */}
        {isBatchMatching && batchProgress ? (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[12px] text-[#334155] tabular-nums">
              <span>Matching selected tracks to open audio sources…</span>
              <span>
                {batchProgress.done}/{batchProgress.total}
              </span>
            </div>
            <div className="w-full h-1.5 rounded-full bg-[#e2e8f0] overflow-hidden">
              <div
                className="dl-progress-fill bg-[#1DB954]"
                style={{
                  transform: `scaleX(${batchProgress.done / Math.max(1, batchProgress.total)})`,
                }}
              />
            </div>
          </div>
        ) : null}

        {localError || submitError ? (
          <p role="alert" className="text-[13px] text-[#b91c1c]">
            {localError || submitError}
          </p>
        ) : null}

        {/* Tracklist */}
        <div className="divide-y divide-[#e2e8f0] rounded-xl border border-[#e2e8f0] max-h-[440px] overflow-y-auto">
          {spotify.tracks.map((track) => {
            const checked = selectedIds.has(track.id);
            const state = trackMatches[track.id];
            const activeCandidate =
              state?.candidates.find((c) => c.id === state.selectedId) ??
              state?.candidates[0] ??
              null;
            const expanded = expandedTrackId === track.id;
            const isPreviewing = playingTrackId === track.id;
            const isPreviewLoading = previewLoadingId === track.id;

            return (
              <div key={track.id} className="p-3 space-y-2.5 bg-white">
                <div className="flex items-center gap-3">
                  <input
                    type="checkbox"
                    checked={checked}
                    aria-label={`Select ${track.title}`}
                    onChange={() =>
                      setSelectedIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(track.id)) next.delete(track.id);
                        else next.add(track.id);
                        return next;
                      })
                    }
                    className="w-4 h-4 accent-[#2563eb] rounded shrink-0 cursor-pointer"
                  />

                  <span className="w-5 text-[12px] text-[#64748b] text-right tabular-nums shrink-0">
                    {track.index}
                  </span>

                  {track.preview_url ? (
                    <button
                      type="button"
                      onClick={() => void handleTogglePreview(track)}
                      aria-label={isPreviewing ? `Pause preview of ${track.title}` : `Preview ${track.title}`}
                      className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 transition-colors duration-150 cursor-pointer ${
                        isPreviewing
                          ? "bg-[#1DB954] text-white"
                          : "bg-[#f1f5f9] hover:bg-[#e2e8f0] text-[#334155]"
                      }`}
                    >
                      {isPreviewLoading ? (
                        <Loader2 size={12} aria-hidden="true" className="animate-spin" />
                      ) : isPreviewing ? (
                        <Pause size={12} aria-hidden="true" fill="currentColor" />
                      ) : (
                        <Play size={12} aria-hidden="true" fill="currentColor" className="ml-0.5" />
                      )}
                    </button>
                  ) : null}

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <p className="text-[13px] font-medium text-[#0f172a] truncate">
                        {track.title}
                      </p>
                      {track.is_explicit ? (
                        <span className="px-1 rounded text-[10px] font-semibold bg-[#f1f5f9] text-[#475569] shrink-0">
                          E
                        </span>
                      ) : null}
                    </div>
                    <p className="text-[12px] text-[#64748b] truncate tabular-nums">
                      {track.artist}
                      {track.duration_seconds ? ` · ${formatDuration(track.duration_seconds)}` : ""}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {state?.status === "matching" ? (
                      <Loader2 size={14} aria-hidden="true" className="animate-spin text-[#2563eb]" />
                    ) : activeCandidate ? (
                      <span
                        className={`hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold border tabular-nums ${confidenceTone(
                          activeCandidate.score,
                        )}`}
                      >
                        {activeCandidate.score}%
                      </span>
                    ) : state?.status === "empty" || state?.status === "error" ? (
                      <span className="text-[11px] font-medium text-[#b91c1c]">No match</span>
                    ) : null}

                    <button
                      type="button"
                      onClick={() => {
                        if (expanded) {
                          setExpandedTrackId(null);
                        } else {
                          setExpandedTrackId(track.id);
                          if (!state || state.candidates.length === 0) {
                            void runSingleTrackMatch(track);
                          }
                        }
                      }}
                      className="inline-flex items-center gap-1 min-h-[28px] px-2.5 rounded-md border border-[#e2e8f0] bg-white hover:bg-[#f8fafc] text-[12px] font-medium text-[#334155] cursor-pointer"
                    >
                      <span>{expanded ? "Close" : activeCandidate ? "Swap" : "Match"}</span>
                    </button>
                  </div>
                </div>

                {expanded ? renderCandidateList(track) : null}
              </div>
            );
          })}
        </div>

        <p className="text-[12px] text-[#64748b] text-center leading-relaxed">
          {spotify.source_note}
        </p>
      </div>
    </section>
  );
}
