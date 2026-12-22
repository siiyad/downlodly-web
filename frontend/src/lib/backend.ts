import { NextRequest, NextResponse } from "next/server";

export type BackendTarget = "p" | "f";

const JOB_ID_RE = /^[a-f0-9]{12,32}$/;
const RETRYABLE_STATUSES = new Set([502, 503, 504]);
const FAILOVER_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524, 530]);
const PRIMARY_CONNECT_TIMEOUT_MS = 3000;
const PRIMARY_HEALTH_CACHE_TTL_MS = 10_000;

interface PrimaryHealthCacheEntry {
  primaryBase: string;
  reachable: boolean;
  expiresAt: number;
}

let primaryHealthCache: PrimaryHealthCacheEntry | null = null;
let inFlightHealthCheck: {
  primaryBase: string;
  promise: Promise<boolean>;
} | null = null;

function readCleanEnv(name: string): string {
  const raw = process.env[name];
  if (!raw) return "";
  return raw.replace(/[\r\n]+/g, "").trim();
}

function setPrimaryHealthCache(primaryBase: string, reachable: boolean): void {
  primaryHealthCache = {
    primaryBase,
    reachable,
    expiresAt: Date.now() + PRIMARY_HEALTH_CACHE_TTL_MS,
  };
}

export function getSharedSecretHeader(): string | null {
  return readCleanEnv("DOWNLODLY_SHARED_SECRET") || null;
}

export function getPrimaryBackendUrl(): string {
  const raw = readCleanEnv("DOWNLODLY_API_URL");
  if (raw) {
    return raw.replace(/\/+$/, "");
  }
  const fallback = readCleanEnv("DOWNLODLY_FALLBACK_API_URL");
  if (fallback) {
    return fallback.replace(/\/+$/, "");
  }
  if (process.env.NODE_ENV !== "production") {
    return "http://127.0.0.1:8000";
  }
  throw new Error("Media backend URL is not configured.");
}

export function getFallbackBackendUrl(): string | null {
  const rawFallback = readCleanEnv("DOWNLODLY_FALLBACK_API_URL");
  if (!rawFallback) return null;
  const normalizedFallback = rawFallback.replace(/\/+$/, "");
  const primary = getPrimaryBackendUrl();
  if (normalizedFallback.toLowerCase() === primary.toLowerCase()) {
    return null;
  }
  return normalizedFallback;
}

export function getBackendBaseUrl(target: BackendTarget = "p"): string {
  if (target === "f") {
    return getFallbackBackendUrl() ?? getPrimaryBackendUrl();
  }
  return getPrimaryBackendUrl();
}

export function isValidJobId(jobId: string): boolean {
  return JOB_ID_RE.test(jobId);
}

export function jobCookieName(jobId: string): string {
  return `dl_jt_${jobId}`;
}

export function jobBackendCookieName(jobId: string): string {
  return `dl_jb_${jobId}`;
}

export function wrapJobTokenWithTarget(
  rawToken: string,
  target: BackendTarget,
): string {
  const clean = rawToken.trim();
  if (clean.startsWith("p.") || clean.startsWith("f.")) {
    return clean;
  }
  return `${target}.${clean}`;
}

export function unwrapJobAuth(
  rawValue: string | null | undefined,
  fallbackTarget?: string | null,
): { token: string; target: BackendTarget } | null {
  const clean = rawValue?.trim();
  if (!clean) return null;
  if (clean.startsWith("p.") && clean.length > 2) {
    return { target: "p", token: clean.slice(2) };
  }
  if (clean.startsWith("f.") && clean.length > 2) {
    return { target: "f", token: clean.slice(2) };
  }
  return {
    target: fallbackTarget === "f" ? "f" : "p",
    token: clean,
  };
}

export function readJobAuthFromRequest(
  request: NextRequest,
  jobId: string,
): { token: string; target: BackendTarget } | null {
  const backendHint = request.cookies.get(jobBackendCookieName(jobId))?.value?.trim();
  const cookieVal = request.cookies.get(jobCookieName(jobId))?.value?.trim();
  if (cookieVal) return unwrapJobAuth(cookieVal, backendHint);
  const headerVal = request.headers.get("x-job-token")?.trim();
  if (headerVal) return unwrapJobAuth(headerVal, backendHint);
  const queryVal = request.nextUrl.searchParams.get("token")?.trim();
  if (queryVal) return unwrapJobAuth(queryVal, backendHint);
  return null;
}

export function readJobTokenFromRequest(
  request: NextRequest,
  jobId: string,
): string | null {
  return readJobAuthFromRequest(request, jobId)?.token ?? null;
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

async function fetchWithTimeout(
  url: string,
  options: RequestInit & {
    timeoutMs: number;
    externalSignal?: AbortSignal;
  },
): Promise<Response> {
  const { timeoutMs, externalSignal, ...fetchInit } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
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
}

function isApplicationJsonTimeout(res: Response): boolean {
  return (
    res.status === 504 &&
    (res.headers.get("content-type") || "").toLowerCase().includes("application/json")
  );
}

function shouldFailoverResponse(res: Response): boolean {
  if (isApplicationJsonTimeout(res)) return false;
  return FAILOVER_STATUSES.has(res.status);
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

  try {
    const first = await fetchWithTimeout(url, {
      ...fetchInit,
      timeoutMs,
      externalSignal,
    });
    if (
      !RETRYABLE_STATUSES.has(first.status) ||
      isApplicationJsonTimeout(first) ||
      externalSignal?.aborted
    ) {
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
  return await fetchWithTimeout(url, {
    ...fetchInit,
    timeoutMs: Math.max(timeoutMs, 30000),
    externalSignal,
  });
}

async function probePrimaryReachable(
  primaryBaseUrl: string,
  connectTimeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<boolean> {
  if (externalSignal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  if (
    primaryHealthCache &&
    primaryHealthCache.primaryBase === primaryBaseUrl &&
    Date.now() < primaryHealthCache.expiresAt
  ) {
    return primaryHealthCache.reachable;
  }

  let entry =
    inFlightHealthCheck && inFlightHealthCheck.primaryBase === primaryBaseUrl
      ? inFlightHealthCheck
      : null;

  if (!entry) {
    const promise = (async () => {
      try {
        const res = await fetchWithTimeout(`${primaryBaseUrl}/api/health`, {
          method: "GET",
          cache: "no-store",
          timeoutMs: connectTimeoutMs,
        });
        await res.body?.cancel().catch(() => undefined);
        const ok = res.ok;
        setPrimaryHealthCache(primaryBaseUrl, ok);
        return ok;
      } catch {
        setPrimaryHealthCache(primaryBaseUrl, false);
        return false;
      }
    })();
    entry = { primaryBase: primaryBaseUrl, promise };
    const createdEntry = entry;
    inFlightHealthCheck = createdEntry;
    void promise.finally(() => {
      if (inFlightHealthCheck === createdEntry) {
        inFlightHealthCheck = null;
      }
    });
  }

  if (!externalSignal) {
    return await entry.promise;
  }

  return await new Promise<boolean>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    externalSignal.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (ok) => {
        externalSignal.removeEventListener("abort", onAbort);
        resolve(ok);
      },
      (err) => {
        externalSignal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export async function fetchBackendWithFailover(
  path: string,
  options: RequestInit & {
    timeoutMs?: number;
    retryDelayMs?: number;
    connectTimeoutMs?: number;
    externalSignal?: AbortSignal;
  } = {},
): Promise<{ response: Response; target: BackendTarget }> {
  const {
    timeoutMs = 25000,
    retryDelayMs = 2000,
    connectTimeoutMs = PRIMARY_CONNECT_TIMEOUT_MS,
    externalSignal,
    ...fetchInit
  } = options;

  const primaryBase = getPrimaryBackendUrl();
  const fallbackBase = getFallbackBackendUrl();
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;

  if (!fallbackBase) {
    const response = await fetchBackendWithColdStartRetry(
      `${primaryBase}${normalizedPath}`,
      { timeoutMs, retryDelayMs, externalSignal, ...fetchInit },
    );
    return { response, target: "p" };
  }

  // Separate reachability detection (fast 3s /api/health preflight, cached 10s in memory)
  // from request execution so healthy Primary probes keep their full operational timeout.
  const isHealthCheck = normalizedPath === "/api/health";
  const primaryAlive = isHealthCheck
    ? true
    : await probePrimaryReachable(primaryBase, connectTimeoutMs, externalSignal);

  if (primaryAlive) {
    try {
      const primaryTimeout = isHealthCheck ? connectTimeoutMs : timeoutMs;
      const primaryRes = await fetchWithTimeout(
        `${primaryBase}${normalizedPath}`,
        {
          ...fetchInit,
          timeoutMs: primaryTimeout,
          externalSignal,
        },
      );
      if (!shouldFailoverResponse(primaryRes)) {
        if (!isHealthCheck || primaryRes.ok) {
          setPrimaryHealthCache(primaryBase, true);
        } else {
          setPrimaryHealthCache(primaryBase, false);
        }
        return { response: primaryRes, target: "p" };
      }
      setPrimaryHealthCache(primaryBase, false);
      await primaryRes.body?.cancel().catch(() => undefined);
    } catch (err) {
      if (externalSignal?.aborted) {
        throw err;
      }
      setPrimaryHealthCache(primaryBase, false);
    }
  }

  // Automatic silent failover to always-on fallback backend (e.g., Render)
  const fallbackRes = await fetchBackendWithColdStartRetry(
    `${fallbackBase}${normalizedPath}`,
    {
      timeoutMs,
      retryDelayMs,
      externalSignal,
      ...fetchInit,
    },
  );
  return { response: fallbackRes, target: "f" };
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
