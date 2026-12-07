import type {
  APIErrorPayload,
  CreateJobRequest,
  CreateJobResponse,
  HealthResponse,
  JobRecord,
  ProbeResponse,
} from "./types";

const STORAGE_KEY = "downlodly.apiBaseUrl";

export function getDefaultApiBaseUrl(): string {
  return (
    process.env.NEXT_PUBLIC_API_BASE_URL ||
    process.env.NEXT_PUBLIC_API_URL ||
    "http://localhost:8000"
  ).replace(/\/+$/, "");
}

export function loadSavedApiBaseUrl(): string {
  if (typeof window === "undefined") return getDefaultApiBaseUrl();
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored && /^https?:\/\//i.test(stored.trim())) {
      return stored.trim().replace(/\/+$/, "");
    }
  } catch {
    // Ignore storage read errors in restricted contexts
  }
  return getDefaultApiBaseUrl();
}

export function saveApiBaseUrl(url: string): string {
  const cleaned = url.trim().replace(/\/+$/, "");
  if (typeof window !== "undefined") {
    try {
      if (!cleaned) {
        window.localStorage.removeItem(STORAGE_KEY);
      } else {
        window.localStorage.setItem(STORAGE_KEY, cleaned);
      }
    } catch {
      // Ignore storage write errors
    }
  }
  return cleaned || getDefaultApiBaseUrl();
}

export class ApiClientError extends Error {
  code: string;
  status: number;

  constructor(message: string, code = "REQUEST_FAILED", status = 500) {
    super(message);
    this.name = "ApiClientError";
    this.code = code;
    this.status = status;
  }
}

async function parseError(res: Response): Promise<ApiClientError> {
  let code = `HTTP_${res.status}`;
  let message = `Request failed with status ${res.status}.`;
  try {
    const data = (await res.json()) as APIErrorPayload;
    if (data?.error?.message) {
      message = data.error.message;
      code = data.error.code || code;
    } else if (typeof data?.detail === "string") {
      message = data.detail;
    }
  } catch {
    // Non-JSON response fallback
  }
  return new ApiClientError(message, code, res.status);
}

export async function fetchHealth(baseUrl: string): Promise<HealthResponse> {
  const res = await fetch(`${baseUrl}/api/health`, {
    method: "GET",
    cache: "no-store",
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as HealthResponse;
}

export async function probeMediaUrl(
  baseUrl: string,
  url: string,
  includePlaylist = true,
): Promise<ProbeResponse> {
  const res = await fetch(`${baseUrl}/api/probe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, include_playlist: includePlaylist }),
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as ProbeResponse;
}

export async function createJob(
  baseUrl: string,
  payload: CreateJobRequest,
): Promise<CreateJobResponse> {
  const res = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as CreateJobResponse;
}

export async function listJobs(baseUrl: string): Promise<JobRecord[]> {
  const res = await fetch(`${baseUrl}/api/jobs`, {
    method: "GET",
    cache: "no-store",
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as JobRecord[];
}

export async function getJob(baseUrl: string, jobId: string): Promise<JobRecord> {
  const res = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(jobId)}`, {
    method: "GET",
    cache: "no-store",
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as JobRecord;
}

export async function cancelJob(baseUrl: string, jobId: string): Promise<JobRecord> {
  const res = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: "POST",
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as JobRecord;
}

export async function deleteJob(baseUrl: string, jobId: string): Promise<void> {
  const res = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(jobId)}`, {
    method: "DELETE",
  });
  if (!res.ok) throw await parseError(res);
}

export function getDownloadUrl(baseUrl: string, jobId: string, bundleZip = false): string {
  const base = `${baseUrl}/api/jobs/${encodeURIComponent(jobId)}/download`;
  return bundleZip ? `${base}?bundle=zip` : base;
}

export function getSingleFileUrl(baseUrl: string, jobId: string, relPath: string): string {
  return `${baseUrl}/api/jobs/${encodeURIComponent(jobId)}/file?path=${encodeURIComponent(relPath)}`;
}

export function getThumbnailProxyUrl(baseUrl: string, thumbUrl: string): string {
  return `${baseUrl}/api/thumbnail?url=${encodeURIComponent(thumbUrl)}`;
}

export function subscribeJobEvents(
  baseUrl: string,
  jobId: string,
  onUpdate: (job: JobRecord) => void,
  onError?: () => void,
): () => void {
  const es = new EventSource(`${baseUrl}/api/jobs/${encodeURIComponent(jobId)}/events`);
  const handler = (event: MessageEvent<string>) => {
    try {
      const parsed = JSON.parse(event.data) as JobRecord;
      onUpdate(parsed);
      if (parsed.status === "completed" || parsed.status === "failed" || parsed.status === "cancelled") {
        es.close();
      }
    } catch {
      // Ignore malformed keep-alive or partial chunk
    }
  };
  es.addEventListener("status", handler as EventListener);
  es.onerror = () => {
    if (onError) onError();
  };
  return () => {
    es.removeEventListener("status", handler as EventListener);
    es.close();
  };
}
