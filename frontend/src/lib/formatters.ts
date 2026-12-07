export const FOLDER_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  template: string;
}> = [
  { id: "by_creator", label: "Creator / Title", template: "{uploader}/{title}" },
  {
    id: "by_collection",
    label: "Creator / Collection / Index",
    template: "{uploader}/{album}/{index} - {title}",
  },
  {
    id: "music_album",
    label: "Artist / Album / Track",
    template: "{artist}/{album}/{track} - {title}",
  },
  {
    id: "podcast_episodes",
    label: "Creator / Episodes / Year",
    template: "{uploader}/Episodes/{year} - {title}",
  },
  { id: "flat", label: "Single flat file", template: "{title}" },
];

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return "--";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unitIdx]}`;
}

export function formatSpeed(bps: number | null | undefined): string {
  if (!bps || bps <= 0) return "";
  return `${formatBytes(bps)}/s`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds)) return "--:--";
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function formatRelativeDate(isoString: string): string {
  try {
    const dt = new Date(isoString);
    return dt.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
  } catch {
    return "";
  }
}

export function extractSourceDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return "Public link";
  }
}

export function sanitizeSegmentClient(value: string | undefined, fallback: string): string {
  const cleaned = (value || "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[. ]+|[. ]+$/g, "");
  return cleaned || fallback;
}

export function previewOrganizedPath(
  templateOrPreset: string,
  meta: {
    title?: string;
    uploader?: string;
    artist?: string;
    album?: string;
    year?: string;
    genre?: string;
    index?: number;
  },
  ext: string,
): string {
  const preset = FOLDER_PRESETS.find((p) => p.id === templateOrPreset);
  const raw = preset ? preset.template : templateOrPreset || "{uploader}/{title}";
  const idx = String(meta.index ?? 1).padStart(2, "0");
  const tokens: Record<string, string> = {
    title: sanitizeSegmentClient(meta.title, "untitled"),
    uploader: sanitizeSegmentClient(meta.uploader, "Open Stream"),
    artist: sanitizeSegmentClient(meta.artist || meta.uploader, "Open Stream"),
    album: sanitizeSegmentClient(meta.album, "Singles"),
    index: idx,
    track: String(meta.index ?? 1),
    year: sanitizeSegmentClient(meta.year, "2026"),
    genre: sanitizeSegmentClient(meta.genre, "Media"),
  };

  let out = raw;
  for (const [key, val] of Object.entries(tokens)) {
    out = out.replaceAll(`{${key}}`, val);
  }
  out = out.replace(/\{[a-zA-Z0-9_]+\}/g, "").replace(/\\/g, "/");
  const parts = out
    .split("/")
    .map((p) => sanitizeSegmentClient(p, ""))
    .filter(Boolean);
  if (parts.length === 0) parts.push(tokens.title);
  parts[parts.length - 1] = `${parts[parts.length - 1]}.${ext}`;
  return parts.join("/");
}
