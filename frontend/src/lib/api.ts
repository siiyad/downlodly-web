import type {
  APIErrorPayload,
  CreateJobRequest,
  CreateJobResponse,
  JobRecord,
  ProbeResponse,
  StructuredErrorDetail,
} from "./types";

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
        : "Request could not be completed",
    message: "The media service could not process this request right now.",
    hint: "Verify the URL and try again in a moment.",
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
): Promise<ProbeResponse> {
  const res = await fetch("/api/inspect", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url,
      include_playlist: includePlaylist,
    }),
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as ProbeResponse;
}

export async function createJob(
  payload: CreateJobRequest,
): Promise<CreateJobResponse> {
  const res = await fetch("/api/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as CreateJobResponse;
}

export async function getJob(jobId: string): Promise<JobRecord> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
    method: "GET",
    cache: "no-store",
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as JobRecord;
}

export async function cancelJob(jobId: string): Promise<JobRecord> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: "POST",
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as JobRecord;
}

export async function deleteJob(jobId: string): Promise<void> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
    method: "DELETE",
  });
  if (!res.ok) throw await parseError(res);
}

export function getDownloadUrl(jobId: string, bundleZip = false): string {
  const base = `/api/jobs/${encodeURIComponent(jobId)}/download`;
  return bundleZip ? `${base}?bundle=zip` : base;
}

export function getSingleFileUrl(jobId: string, relPath: string): string {
  return `/api/jobs/${encodeURIComponent(jobId)}/file?path=${encodeURIComponent(relPath)}`;
}

export function getThumbnailProxyUrl(thumbUrl: string): string {
  return `/api/thumbnail?url=${encodeURIComponent(thumbUrl)}`;
}

function isTerminalStage(status: JobRecord["status"]): boolean {
  return (
    status === "completed" || status === "failed" || status === "cancelled"
  );
}

export function subscribeJobEvents(
  jobId: string,
  onUpdate: (job: JobRecord) => void,
  onError?: () => void,
): () => void {
  let closed = false;
  let es: EventSource | null = null;
  let pollTimer: number | null = null;

  const stopAll = () => {
    closed = true;
    if (es) {
      es.close();
      es = null;
    }
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const startPollingFallback = () => {
    if (closed || pollTimer !== null) return;
    let consecutiveFailures = 0;
    const pollOnce = async () => {
      if (closed) return;
      try {
        const latest = await getJob(jobId);
        consecutiveFailures = 0;
        onUpdate(latest);
        if (isTerminalStage(latest.status)) {
          stopAll();
        }
      } catch {
        consecutiveFailures += 1;
        if (consecutiveFailures >= 5) {
          stopAll();
          if (onError) onError();
        }
      }
    };
    void pollOnce();
    pollTimer = window.setInterval(() => {
      void pollOnce();
    }, 1500);
  };

  es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/events`);
  const handler = (event: MessageEvent<string>) => {
    try {
      const parsed = JSON.parse(event.data) as JobRecord;
      onUpdate(parsed);
      if (isTerminalStage(parsed.status)) {
        stopAll();
      }
    } catch {
      // Ignore malformed keep-alive chunk
    }
  };
  es.addEventListener("status", handler as EventListener);
  es.onerror = () => {
    if (es) {
      es.removeEventListener("status", handler as EventListener);
      es.close();
      es = null;
    }
    startPollingFallback();
  };

  return stopAll;
}
