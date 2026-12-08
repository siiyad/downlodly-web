import { NextRequest, NextResponse } from "next/server";

const JOB_ID_RE = /^[a-f0-9]{12,32}$/;
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

export function getSharedSecretHeader(): string | null {
  const val = process.env.DOWNLODLY_SHARED_SECRET?.trim();
  return val || null;
}

export function getBackendBaseUrl(): string {
  const raw = process.env.DOWNLODLY_API_URL?.trim();
  if (raw) {
    return raw.replace(/\/+$/, "");
  }
  if (process.env.NODE_ENV !== "production") {
    return "http://127.0.0.1:8000";
  }
  throw new Error("Media backend URL is not configured.");
}

export function isValidJobId(jobId: string): boolean {
  return JOB_ID_RE.test(jobId);
}

export function jobCookieName(jobId: string): string {
  return `dl_jt_${jobId}`;
}

export function readJobTokenFromRequest(
  request: NextRequest,
  jobId: string,
): string | null {
  const cookieVal = request.cookies.get(jobCookieName(jobId))?.value?.trim();
  if (cookieVal) return cookieVal;
  const headerVal = request.headers.get("x-job-token")?.trim();
  if (headerVal) return headerVal;
  const queryVal = request.nextUrl.searchParams.get("token")?.trim();
  if (queryVal) return queryVal;
  return null;
}

export function buildStreamingProxyHeaders(
  upstream: Response,
  options: {
    defaultAcceptRanges?: boolean;
    fallbackFilename?: string;
  } = {},
): Headers {
  const headers = new Headers();
  headers.set(
    "Content-Type",
    upstream.headers.get("content-type") || "application/octet-stream",
  );
  const disposition = upstream.headers.get("content-disposition");
  if (disposition) {
    headers.set("Content-Disposition", disposition);
  } else if (options.fallbackFilename) {
    const ascii =
      options.fallbackFilename
        .replace(/[^\x20-\x7e]/g, "")
        .replace(/["\\;\r\n]+/g, "")
        .trim() || "download";
    headers.set(
      "Content-Disposition",
      `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(options.fallbackFilename)}`,
    );
  }
  const length = upstream.headers.get("content-length");
  if (length) headers.set("Content-Length", length);
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) headers.set("Content-Range", contentRange);
  const acceptRanges = upstream.headers.get("accept-ranges");
  if (acceptRanges) {
    headers.set("Accept-Ranges", acceptRanges);
  } else if (options.defaultAcceptRanges) {
    headers.set("Accept-Ranges", "bytes");
  }
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return headers;
}

export function isHttpsRequest(request: NextRequest): boolean {
  const forwardedProto = request.headers.get("x-forwarded-proto");
  if (forwardedProto) {
    return forwardedProto.split(",")[0].trim().toLowerCase() === "https";
  }
  return request.nextUrl.protocol === "https:";
}

export async function fetchBackendWithColdStartRetry(
  url: string,
  options: RequestInit & {
    timeoutMs?: number;
    retryDelayMs?: number;
    externalSignal?: AbortSignal;
  } = {},
): Promise<Response> {
  const {
    timeoutMs = 25000,
    retryDelayMs = 2000,
    externalSignal,
    ...fetchInit
  } = options;

  const attempt = async (ms: number): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      const mergedHeaders = new Headers(fetchInit.headers);
      const sharedSecret = getSharedSecretHeader();
      if (sharedSecret && !mergedHeaders.has("X-Downlodly-Key")) {
        mergedHeaders.set("X-Downlodly-Key", sharedSecret);
      }
      return await fetch(url, {
        ...fetchInit,
        headers: mergedHeaders,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  };

  try {
    const first = await attempt(timeoutMs);
    const isJsonTimeout =
      first.status === 504 &&
      (first.headers.get("content-type") || "").toLowerCase().includes("application/json");
    if (!RETRYABLE_STATUSES.has(first.status) || isJsonTimeout || externalSignal?.aborted) {
      return first;
    }
    await first.body?.cancel().catch(() => undefined);
  } catch (err) {
    if (externalSignal?.aborted) {
      throw err;
    }
  }

  await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs));
  if (externalSignal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  return await attempt(Math.max(timeoutMs, 30000));
}

export function cleanErrorJson(
  status: number,
  code: string,
  title: string,
  message: string,
  hint: string | null = null,
): NextResponse {
  return NextResponse.json(
    {
      error: {
        code,
        title,
        message,
        hint,
      },
    },
    { status },
  );
}

export async function forwardBackendError(res: Response): Promise<NextResponse> {
  let code = `HTTP_${res.status}`;
  let title =
    res.status === 401
      ? "Authentication required"
      : res.status === 403
        ? "Access denied"
        : "Request could not be completed";
  let message =
    res.status === 401
      ? "Backend authorization key is missing or invalid."
      : res.status === 403
        ? "Unauthorized access."
        : res.status === 404
          ? "Requested media job was not found."
          : "Could not process this request right now.";
  let hint: string | null = null;

  try {
    const body = (await res.json()) as {
      error?: { code?: string; title?: string; message?: string; hint?: string | null };
      detail?: string;
    };
    if (body?.error?.message) {
      code = body.error.code || code;
      title = body.error.title || title;
      message = body.error.message;
      hint = body.error.hint ?? null;
    } else if (typeof body?.detail === "string" && res.status < 500) {
      message = body.detail;
    }
  } catch {
    // Non-JSON upstream error fallback
  }

  return cleanErrorJson(res.status, code, title, message, hint);
}

export function sanitizeJobPayload(raw: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...raw };
  delete copy.logs;
  delete copy.source_url;
  delete copy.access_token;
  return copy;
}
