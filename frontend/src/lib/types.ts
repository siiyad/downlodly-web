export type JobMode = "video" | "audio" | "hls_remux";

export type ContainerFormat =
  | "mp4"
  | "mkv"
  | "webm"
  | "mp3"
  | "m4a"
  | "flac"
  | "opus"
  | "wav";

export type JobStage =
  | "queued"
  | "probing"
  | "downloading"
  | "converting"
  | "tagging"
  | "packaging"
  | "completed"
  | "failed"
  | "cancelled";

export type ThemeMode = "dark" | "light";

export interface StructuredErrorDetail {
  code: string;
  title: string;
  message: string;
  hint?: string | null;
  can_retry_with_cookies?: boolean;
  can_retry_locally?: boolean;
}

export interface MediaFormatOption {
  format_id: string;
  ext: string;
  label: string;
  kind: "video_audio" | "video_only" | "audio_only" | "hls" | string;
  resolution: string | null;
  height: number | null;
  fps: number | null;
  vcodec: string | null;
  acodec: string | null;
  tbr_kbps: number | null;
  filesize_bytes: number | null;
  protocol: string | null;
}

export interface PlaylistEntryItem {
  index: number;
  id: string;
  title: string;
  url: string;
  duration_seconds: number | null;
  thumbnail_url: string | null;
  uploader: string | null;
}

export interface SuggestedMetadata {
  title: string;
  artist: string;
  album: string;
  year: string;
  genre: string;
}

export interface ProbeResponse {
  source_type: "single" | "hls" | "playlist" | string;
  url: string;
  webpage_url: string;
  extractor: string;
  title: string;
  uploader: string;
  duration_seconds: number | null;
  thumbnail_url: string | null;
  is_live: boolean;
  has_subtitles: boolean;
  formats: MediaFormatOption[];
  entries: PlaylistEntryItem[];
  suggested_metadata: SuggestedMetadata;
}

export interface OrganizationConfig {
  folder_template: string;
  custom_title?: string;
  custom_artist?: string;
  custom_album?: string;
  custom_year?: string;
  custom_genre?: string;
}

export interface BatchItemInput {
  url: string;
  title?: string;
  index: number;
}

export interface CreateJobRequest {
  url?: string;
  items?: BatchItemInput[];
  mode: JobMode;
  format_id?: string | null;
  quality_preset: string;
  container: ContainerFormat;
  audio_bitrate: "320k" | "256k" | "192k" | "128k";
  embed_metadata: boolean;
  embed_thumbnail: boolean;
  embed_subtitles: boolean;
  clip_start?: string;
  clip_end?: string;
  cookies_txt?: string;
  organization: OrganizationConfig;
}

export interface CreateJobResponse {
  job_id: string;
  status: JobStage;
  created_at: string;
  events_url: string;
  download_url: string;
}

export interface OutputFileInfo {
  relative_path: string;
  filename: string;
  size_bytes: number;
  mime_type: string;
  sha256: string;
  embedded_tags: Record<string, string>;
}

export interface JobItemProgress {
  index: number;
  title: string;
  url: string;
  status: JobStage;
  percent: number;
  output_path: string | null;
  error: string | null;
}

export interface JobRecord {
  job_id: string;
  status: JobStage;
  mode: JobMode;
  container: ContainerFormat;
  title: string;
  source_url: string;
  percent: number;
  speed_bps: number | null;
  eta_seconds: number | null;
  downloaded_bytes: number;
  total_bytes: number | null;
  current_item_index: number;
  total_items: number;
  items: JobItemProgress[];
  outputs: OutputFileInfo[];
  zip_ready: boolean;
  zip_size_bytes: number | null;
  logs: string[];
  error: string | null;
  error_detail?: StructuredErrorDetail | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
  organization_template: string;
  fromLocalHistory?: boolean;
}

export interface HealthResponse {
  status: string;
  app: string;
  version: string;
  ffmpeg: boolean;
  yt_dlp: boolean;
  yt_dlp_version: string;
  ffmpeg_version: string;
  active_jobs: number;
  total_jobs: number;
  disk_free_bytes: number;
}

export interface APIErrorPayload {
  error?: {
    code?: string;
    title?: string;
    message?: string;
    hint?: string | null;
    can_retry_with_cookies?: boolean;
    can_retry_locally?: boolean;
    details?: unknown;
  };
  detail?: string;
}
