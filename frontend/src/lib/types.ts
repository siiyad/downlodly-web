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

export interface StructuredErrorDetail {
  code: string;
  title: string;
  message: string;
  hint?: string | null;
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

export type ImageFormatOption = "original" | "png" | "jpg" | "webp";

export interface ImageInfo {
  width: number | null;
  height: number | null;
  original_format: string;
  filesize_bytes: number | null;
  preview_url: string | null;
  output_formats: string[];
  resize_presets: string[];
}

export interface SpotifyCandidate {
  id: string;
  url: string;
  title: string;
  uploader: string;
  duration_seconds: number | null;
  thumbnail_url: string | null;
  score: number;
  match_label: string;
  duration_diff_seconds: number | null;
  reasons: string[];
}

export interface SpotifyTrackInfo {
  index: number;
  id: string;
  title: string;
  artist: string;
  album: string;
  year: string;
  duration_seconds: number | null;
  thumbnail_url: string | null;
  spotify_url: string;
  preview_url: string | null;
  is_explicit: boolean;
  candidates: SpotifyCandidate[];
}

export interface SpotifyProbeInfo {
  kind: "track" | "album" | "playlist" | string;
  id: string;
  title: string;
  subtitle: string;
  year: string;
  thumbnail_url: string | null;
  spotify_url: string;
  total_tracks: number;
  tracks: SpotifyTrackInfo[];
  source_note: string;
}

export interface SpotifyMatchRequest {
  title: string;
  artist: string;
  duration_seconds?: number | null;
  custom_query?: string | null;
  limit?: number;
}

export interface SpotifyMatchResponse {
  query: string;
  candidates: SpotifyCandidate[];
}

export interface ProbeResponse {
  source_type:
    | "single"
    | "hls"
    | "playlist"
    | "audio"
    | "image"
    | "spotify_track"
    | "spotify_collection"
    | string;
  url: string;
  webpage_url: string;
  direct_url?: string | null;
  title: string;
  uploader: string;
  duration_seconds: number | null;
  thumbnail_url: string | null;
  image_info?: ImageInfo | null;
  is_live: boolean;
  has_subtitles: boolean;
  formats: MediaFormatOption[];
  entries: PlaylistEntryItem[];
  suggested_metadata: SuggestedMetadata;
  spotify_info?: SpotifyProbeInfo | null;
}

export type StreamDownloadKind = "image" | "direct" | "audio" | "video";

export interface StreamDownloadRequest {
  url: string;
  kind: StreamDownloadKind;
  image_format?: ImageFormatOption;
  image_quality?: number;
  image_max_width?: number | null;
  container?: ContainerFormat;
  audio_bitrate?: "320k" | "256k" | "192k" | "128k";
  format_id?: string | null;
  quality_preset?: string;
  title?: string;
  artist?: string;
  album?: string;
  year?: string;
  genre?: string;
}

export interface OrganizationConfig {
  folder_template: string;
  custom_title?: string;
  custom_artist?: string;
  custom_album?: string;
  custom_year?: string;
  custom_genre?: string;
  custom_thumbnail_url?: string;
}

export interface BatchItemInput {
  url: string;
  title?: string;
  index: number;
  artist?: string;
  album?: string;
  year?: string;
  genre?: string;
  thumbnail_url?: string;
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
  access_token?: string;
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
  stage_label?: string | null;
  mode: JobMode;
  container: string;
  title: string;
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
  error: string | null;
  error_detail?: StructuredErrorDetail | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
  organization_template: string;
  fromLocalHistory?: boolean;
  consumed?: boolean;
}

export interface APIErrorPayload {
  error?: {
    code?: string;
    title?: string;
    message?: string;
    hint?: string | null;
  };
  detail?: string;
}

export type JobDeliveryStatus = "idle" | "saving" | "saved" | "expired" | "error";

export interface DirectStreamState {
  id: string;
  title: string;
  formatLabel: string;
  container: string;
  status: "streaming" | "completed" | "failed" | "cancelled";
  loadedBytes: number;
  totalBytes: number | null;
  filename?: string;
  blobUrl?: string;
  error?: StructuredErrorDetail | null;
}

export interface HelperHealthResponse {
  status: string;
  protocol?: number;
}

export interface HelperInfoResponse {
  status: string;
  protocol: number;
  helper_version: string;
  ytdlp_version: string;
  ffmpeg_available: boolean;
  ffprobe_available: boolean;
  deno_available: boolean;
  node_available: boolean;
  aria2c_available: boolean;
  pot_configured: boolean;
  local_mode: boolean;
  save_dir_name?: string | null;
}

export interface DownloadTicketResponse {
  ticket: string;
  expires_at: string;
  download_url: string;
  file_url_base: string;
}

export interface SaveLocalResponse {
  saved_count: number;
  directory_name: string;
  relative_paths: string[];
}

export interface AppUpdateCheckResponse {
  current_version: string;
  latest_version: string | null;
  update_available: boolean;
  release_url: string | null;
  notes?: string | null;
  pub_date?: string | null;
  in_app_updater: boolean;
  error?: string | null;
}

export interface AppUpdateTriggerResponse {
  triggered: boolean;
  message: string;
}

export type HelperSetupReason =
  | "not_running"
  | "pairing_needed"
  | "permission_blocked"
  | "safari_unsupported"
  | "outdated_protocol";

export interface HelperConnectionState {
  status: "idle" | "checking" | "connected" | HelperSetupReason;
  port: number;
  baseUrl: string;
  sameOrigin: boolean;
  info: HelperInfoResponse | null;
  protocol: number | null;
  message: string | null;
}
