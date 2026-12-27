import {
  getApiMode,
  getHelperAuthHeaders,
  getHelperBaseUrl,
  isHelperMode,
} from "./helper-config";
import type {
  APIErrorPayload,
  AppUpdateCheckResponse,
  AppUpdateTriggerResponse,
  CreateJobRequest,
  CreateJobResponse,
  DownloadTicketResponse,
  JobRecord,
  ProbeResponse,
  SaveLocalResponse,
  SpotifyMatchRequest,
  SpotifyMatchResponse,
  StreamDownloadRequest,
  StructuredErrorDetail,
} from "./types";

export { getApiMode, isHelperMode };

function apiBase(): string {
  return isHelperMode() ? getHelperBaseUrl() : "";
}

function buildRequestHeaders(options?: {
  json?: boolean;
  accept?: string;
  jobToken?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {};
  if (options?.json) {
    headers["Content-Type"] = "application/json";
  }
  if (options?.accept) {
    headers.Accept = options.accept;
  }
  if (isHelperMode()) {
    Object.assign(headers, getHelperAuthHeaders(options?.jobToken));
  }
  return headers;
}

export class ApiClientError extends Error {
  code: string;
  title: string;
  hint: string | null;
  status: number;

  constructor(detail: StructuredErrorDetail, status = 500) {
    super(detail.message);
    this.name = "ApiClientError";
    this.code = detail.code;
    this.title = detail.title;
    this.hint = detail.hint ?? null;
    this.status = status;
  }

  toStructured(): StructuredErrorDetail {
    return {
      code: this.code,
      title: this.title,
      message: this.message,
      hint: this.hint,
    };
  }
}

async function parseError(res: Response): Promise<ApiClientError> {
  let detail: StructuredErrorDetail = {
    code: `HTTP_${res.status}`,
    title:
      res.status === 429
        ? "Rate limited by source"
        : res.status === 401
          ? "Pairing required"
          : "Request could not be completed",
    message:
      res.status === 401 && isHelperMode()
        ? "Your local helper pairing token is missing or invalid."
        : "The media service could not process this request right now.",
    hint:
      res.status === 401 && isHelperMode()
        ? "Run `downlodly-helper pair --open` to authorize this browser."
        : "Verify the URL and try again in a moment.",
  };

  try {
    const data = (await res.json()) as APIErrorPayload;
    if (data?.error?.message) {
      detail = {
        code: data.error.code || detail.code,
        title: data.error.title || detail.title,
        message: data.error.message,
        hint: data.error.hint ?? null,
      };
    } else if (typeof data?.detail === "string") {
      detail.message = data.detail;
    }
  } catch {
    // Non-JSON response fallback
  }
  return new ApiClientError(detail, res.status);
}

export async function inspectMediaUrl(
  url: string,
  includePlaylist = true,
  options?: { cookiesTxt?: string },
): Promise<ProbeResponse> {
  const helperMode = isHelperMode();
  const endpoint = helperMode ? `${apiBase()}/api/probe` : "/api/inspect";
  const body: {
    url: string;
    include_playlist: boolean;
    cookies_txt?: string;
  } = {
    url,
    include_playlist: includePlaylist,
  };
  const trimmedCookies = helperMode ? options?.cookiesTxt?.trim() : "";
  if (helperMode && trimmedCookies) {
    body.cookies_txt = trimmedCookies;
  }

  const res = await fetch(endpoint, {
    method: "POST",
    headers: buildRequestHeaders({ json: true }),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as ProbeResponse;
}

export async function createJob(
  payload: CreateJobRequest,
): Promise<CreateJobResponse> {
  const helperMode = isHelperMode();
  const outgoing: CreateJobRequest = { ...payload };
  if (!helperMode || !outgoing.cookies_txt?.trim()) {
    delete outgoing.cookies_txt;
  } else {
    outgoing.cookies_txt = outgoing.cookies_txt.trim();
  }

  const res = await fetch(`${apiBase()}/api/jobs`, {
    method: "POST",
    headers: buildRequestHeaders({ json: true }),
    body: JSON.stringify(outgoing),
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as CreateJobResponse;
}

export async function getJob(
  jobId: string,
  jobToken?: string,
): Promise<JobRecord> {
  const res = await fetch(`${apiBase()}/api/jobs/${encodeURIComponent(jobId)}`, {
    method: "GET",
    headers: buildRequestHeaders({ jobToken }),
    cache: "no-store",
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as JobRecord;
}

export async function cancelJob(
  jobId: string,
  jobToken?: string,
): Promise<JobRecord> {
  const res = await fetch(
    `${apiBase()}/api/jobs/${encodeURIComponent(jobId)}/cancel`,
    {
      method: "POST",
      headers: buildRequestHeaders({ jobToken }),
    },
  );
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as JobRecord;
}

export async function deleteJob(
  jobId: string,
  jobToken?: string,
): Promise<void> {
  const res = await fetch(`${apiBase()}/api/jobs/${encodeURIComponent(jobId)}`, {
    method: "DELETE",
    headers: buildRequestHeaders({ jobToken }),
  });
  if (!res.ok) throw await parseError(res);
}

export async function issueDownloadTicket(
  jobId: string,
  jobToken?: string,
): Promise<DownloadTicketResponse> {
  const res = await fetch(
    `${apiBase()}/api/jobs/${encodeURIComponent(jobId)}/download-ticket`,
    {
      method: "POST",
      headers: buildRequestHeaders({ jobToken }),
    },
  );
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as DownloadTicketResponse;
}

export async function saveJobToLocalDir(
  jobId: string,
  jobToken?: string,
): Promise<SaveLocalResponse> {
  const res = await fetch(
    `${apiBase()}/api/jobs/${encodeURIComponent(jobId)}/save-local`,
    {
      method: "POST",
      headers: buildRequestHeaders({ jobToken }),
    },
  );
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as SaveLocalResponse;
}

export function isDownloadTicketUsable(
  ticket: DownloadTicketResponse | null | undefined,
  bufferMs = 5000,
): ticket is DownloadTicketResponse {
  if (!ticket?.ticket || !ticket.download_url) return false;
  const expiresMs = Date.parse(ticket.expires_at);
  return Number.isFinite(expiresMs) && expiresMs > Date.now() + bufferMs;
}

export function buildTicketedDownloadUrl(
  ticket: DownloadTicketResponse,
  bundleZip = false,
): string {
  const base = `${apiBase()}${ticket.download_url}`;
  if (!bundleZip) return base;
  return `${base}${base.includes("?") ? "&" : "?"}bundle=zip`;
}

export function buildTicketedFileUrl(
  ticket: DownloadTicketResponse,
  relPath: string,
): string {
  const base = `${apiBase()}${ticket.file_url_base}`;
  return `${base}${base.includes("?") ? "&" : "?"}path=${encodeURIComponent(relPath)}`;
}

export function isMobileBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(ua)) {
    return true;
  }
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}

export function getDownloadUrl(
  jobId: string,
  bundleZip = false,
  token?: string,
  ticket?: string,
): string {
  const base = `${apiBase()}/api/jobs/${encodeURIComponent(jobId)}/download`;
  const params = new URLSearchParams();
  if (isHelperMode()) {
    if (ticket) params.set("ticket", ticket);
  } else if (token) {
    params.set("token", token);
  }
  if (bundleZip) params.set("bundle", "zip");
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

export function getSingleFileUrl(
  jobId: string,
  relPath: string,
  token?: string,
  ticket?: string,
): string {
  const params = new URLSearchParams({ path: relPath });
  if (isHelperMode()) {
    if (ticket) params.set("ticket", ticket);
  } else if (token) {
    params.set("token", token);
  }
  return `${apiBase()}/api/jobs/${encodeURIComponent(jobId)}/file?${params.toString()}`;
}

export function getThumbnailProxyUrl(thumbUrl: string): string {
  return `${apiBase()}/api/thumbnail?url=${encodeURIComponent(thumbUrl)}`;
}

export async function searchSpotifyMatches(
  payload: SpotifyMatchRequest,
  signal?: AbortSignal,
): Promise<SpotifyMatchResponse> {
  const res = await fetch(`${apiBase()}/api/spotify/match`, {
    method: "POST",
    headers: buildRequestHeaders({ json: true }),
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as SpotifyMatchResponse;
}

export function getSpotifyPreviewProxyUrl(previewUrl: string): string {
  return `${apiBase()}/api/spotify/preview?url=${encodeURIComponent(previewUrl)}`;
}

export async function checkAppUpdate(
  force = false,
): Promise<AppUpdateCheckResponse> {
  const qs = force ? "?force=1" : "";
  const res = await fetch(`${apiBase()}/api/app/update-check${qs}`, {
    method: "GET",
    headers: buildRequestHeaders(),
    cache: "no-store",
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as AppUpdateCheckResponse;
}

export async function triggerAppUpdate(): Promise<AppUpdateTriggerResponse> {
  const res = await fetch(`${apiBase()}/api/app/trigger-update`, {
    method: "POST",
    headers: buildRequestHeaders({ json: true }),
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as AppUpdateTriggerResponse;
}

function extractFilenameFromDisposition(
  disposition: string | null,
  fallback: string,
): string {
  if (disposition) {
    const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
    if (utf8Match?.[1]) {
      try {
        return decodeURIComponent(utf8Match[1].trim().replace(/^"|"$/g, ""));
      } catch {
        // Fallback below
      }
    }
    const asciiMatch = /filename="([^"]+)"/i.exec(disposition) || /filename=([^;]+)/i.exec(disposition);
    if (asciiMatch?.[1]) {
      const cleaned = asciiMatch[1].trim().replace(/^"|"$/g, "");
      if (cleaned) return cleaned;
    }
  }
  return fallback;
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  triggerNativeDownload(objectUrl, filename);
  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1500);
}

export function triggerNativeDownload(url: string, filename?: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  if (filename) {
    anchor.download = filename;
  }
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

async function consumeResponseAndSave(
  res: Response,
  fallbackFilename: string,
  onProgress?: (loadedBytes: number, totalBytes: number | null) => void,
): Promise<{ filename: string; bytes: number; mimeType: string; blobUrl: string }> {
  const mimeType = res.headers.get("content-type") || "application/octet-stream";
  const filename = extractFilenameFromDisposition(
    res.headers.get("content-disposition"),
    fallbackFilename,
  );
  const lengthHeader = res.headers.get("content-length");
  const parsedLen = lengthHeader ? Number(lengthHeader) : NaN;
  const totalBytes = Number.isFinite(parsedLen) && parsedLen > 0 ? parsedLen : null;

  let blob: Blob;
  if (!res.body) {
    blob = await res.blob();
    onProgress?.(blob.size, blob.size || totalBytes);
  } else {
    const reader = res.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let loadedBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(new Uint8Array(value));
        loadedBytes += value.byteLength;
        onProgress?.(loadedBytes, totalBytes);
      }
    }

    blob = new Blob(chunks, { type: mimeType });
  }

  const blobUrl = URL.createObjectURL(blob);
  if (!isMobileBrowser()) {
    triggerNativeDownload(blobUrl, filename);
  }
  return { filename, bytes: blob.size, mimeType, blobUrl };
}

export async function streamDirectDownload(
  payload: StreamDownloadRequest,
  options: {
    fallbackFilename?: string;
    onProgress?: (loadedBytes: number, totalBytes: number | null) => void;
    signal?: AbortSignal;
  } = {},
): Promise<{ filename: string; bytes: number; mimeType: string; blobUrl: string }> {
  const res = await fetch(`${apiBase()}/api/stream-download`, {
    method: "POST",
    headers: buildRequestHeaders({ json: true }),
    body: JSON.stringify(payload),
    signal: options.signal,
  });
  if (!res.ok) throw await parseError(res);
  return consumeResponseAndSave(
    res,
    options.fallbackFilename || "downlodly-media",
    options.onProgress,
  );
}

export async function downloadOneTimeJobFile(
  jobId: string,
  options: {
    fallbackFilename?: string;
    bundleZip?: boolean;
    token?: string;
    ticket?: DownloadTicketResponse | null;
    onProgress?: (loadedBytes: number, totalBytes: number | null) => void;
    signal?: AbortSignal;
  } = {},
): Promise<{
  filename: string;
  bytes: number;
  mimeType: string;
  ticket?: DownloadTicketResponse;
}> {
  const filename = options.fallbackFilename || `downlodly-${jobId}`;
  if (isHelperMode()) {
    const activeTicket = isDownloadTicketUsable(options.ticket)
      ? options.ticket
      : await issueDownloadTicket(jobId, options.token);
    const downloadUrl = buildTicketedDownloadUrl(
      activeTicket,
      Boolean(options.bundleZip),
    );
    triggerNativeDownload(downloadUrl, filename);
    return {
      filename,
      bytes: 0,
      mimeType: "application/octet-stream",
      ticket: activeTicket,
    };
  }
  const downloadUrl = getDownloadUrl(jobId, options.bundleZip, options.token);
  triggerNativeDownload(downloadUrl, filename);
  return { filename, bytes: 0, mimeType: "application/octet-stream" };
}

function isTerminalStage(status: JobRecord["status"]): boolean {
  return (
    status === "completed" || status === "failed" || status === "cancelled"
  );
}

function parseSseBlock(block: string): { event: string; data: string } | null {
  let eventName = "message";
  const dataLines: string[] = [];
  const lines = block.split("\n");
  for (const line of lines) {
    if (!line || line.startsWith(":")) continue;
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") {
      eventName = value.trim() || "message";
    } else if (field === "data") {
      dataLines.push(value);
    }
  }
  if (dataLines.length === 0) return null;
  return { event: eventName, data: dataLines.join("\n") };
}

export function subscribeJobEvents(
  jobId: string,
  onUpdate: (job: JobRecord) => void,
  onError?: () => void,
  options?: { token?: string },
): () => void {
  const helperMode = isHelperMode();
  const jobToken = options?.token;
  let closed = false;
  let es: EventSource | null = null;
  let streamAbort: AbortController | null = null;
  let pollTimer: number | null = null;
  let idleWatchdogTimer: number | null = null;
  let reconnectTimer: number | null = null;
  let sseReconnectAttempts = 0;
  let lastEventAt = Date.now();
  let lastStage: JobRecord["status"] = "queued";

  const stopPolling = () => {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const stopAll = () => {
    closed = true;
    if (es) {
      es.close();
      es = null;
    }
    if (streamAbort) {
      streamAbort.abort();
      streamAbort = null;
    }
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (idleWatchdogTimer !== null) {
      window.clearInterval(idleWatchdogTimer);
      idleWatchdogTimer = null;
    }
    stopPolling();
  };

  const applyJobUpdate = (parsed: JobRecord) => {
    if (closed) return;
    sseReconnectAttempts = 0;
    lastEventAt = Date.now();
    lastStage = parsed.status;
    stopPolling();
    onUpdate(parsed);
    if (isTerminalStage(parsed.status)) {
      stopAll();
    }
  };

  const startPollingFallback = () => {
    if (closed || pollTimer !== null) return;
    let consecutiveFailures = 0;
    const pollOnce = async () => {
      if (closed) return;
      try {
        const latest = await getJob(jobId, jobToken);
        consecutiveFailures = 0;
        lastEventAt = Date.now();
        lastStage = latest.status;
        onUpdate(latest);
        if (isTerminalStage(latest.status)) {
          stopAll();
        }
      } catch (err) {
        if (
          err instanceof ApiClientError &&
          (err.status === 401 || err.status === 403 || err.status === 404)
        ) {
          stopAll();
          if (onError) onError();
          return;
        }
        consecutiveFailures += 1;
        if (consecutiveFailures >= 12) {
          stopAll();
          if (onError) onError();
        }
      }
    };
    void pollOnce();
    pollTimer = window.setInterval(() => {
      void pollOnce();
    }, 2000);
  };

  idleWatchdogTimer = window.setInterval(() => {
    if (closed || isTerminalStage(lastStage)) return;
    if (Date.now() - lastEventAt > 4000) {
      startPollingFallback();
    }
  }, 1000);

  const scheduleReconnect = (connectFn: () => void) => {
    if (closed) return;
    startPollingFallback();
    if (sseReconnectAttempts < 5 && reconnectTimer === null) {
      sseReconnectAttempts += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connectFn();
      }, 1800);
    }
  };

  const connectFetchSse = () => {
    if (closed) return;
    if (streamAbort) {
      streamAbort.abort();
      streamAbort = null;
    }
    const controller = new AbortController();
    streamAbort = controller;

    void (async () => {
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      try {
        const res = await fetch(
          `${apiBase()}/api/jobs/${encodeURIComponent(jobId)}/events`,
          {
            method: "GET",
            headers: buildRequestHeaders({
              accept: "text/event-stream",
              jobToken,
            }),
            cache: "no-store",
            signal: controller.signal,
          },
        );

        if (res.status === 401 || res.status === 403 || res.status === 404) {
          stopAll();
          if (onError) onError();
          return;
        }
        if (!res.ok || !res.body) {
          throw new Error(`SSE HTTP ${res.status}`);
        }

        reader = res.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";

        while (!closed && !controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          buffer += decoder.decode(value, { stream: true });
          buffer = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

          let boundary = buffer.indexOf("\n\n");
          while (boundary !== -1 && !closed) {
            const rawBlock = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const parsedBlock = parseSseBlock(rawBlock);
            if (
              parsedBlock &&
              (parsedBlock.event === "status" || parsedBlock.event === "message")
            ) {
              try {
                const job = JSON.parse(parsedBlock.data) as JobRecord;
                applyJobUpdate(job);
              } catch {
                // Ignore malformed keep-alive chunk
              }
            }
            boundary = buffer.indexOf("\n\n");
          }
        }

        if (!closed && !controller.signal.aborted && !isTerminalStage(lastStage)) {
          scheduleReconnect(connectFetchSse);
        }
      } catch {
        if (controller.signal.aborted || closed) return;
        scheduleReconnect(connectFetchSse);
      } finally {
        if (reader) {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
        if (streamAbort === controller) {
          streamAbort = null;
        }
      }
    })();
  };

  const connectEventSource = () => {
    if (closed) return;
    if (es) {
      es.close();
      es = null;
    }
    const source = new EventSource(
      `/api/jobs/${encodeURIComponent(jobId)}/events`,
    );
    es = source;

    const handler = (event: MessageEvent<string>) => {
      if (closed) return;
      try {
        const parsed = JSON.parse(event.data) as JobRecord;
        applyJobUpdate(parsed);
      } catch {
        // Ignore malformed keep-alive chunk
      }
    };

    source.addEventListener("status", handler as EventListener);
    source.onerror = () => {
      if (es === source) {
        source.removeEventListener("status", handler as EventListener);
        source.close();
        es = null;
      }
      scheduleReconnect(connectEventSource);
    };
  };

  if (helperMode) {
    connectFetchSse();
  } else {
    connectEventSource();
  }
  return stopAll;
}
