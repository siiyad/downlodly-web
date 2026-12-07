import { NextRequest, NextResponse } from "next/server";

const JOB_ID_RE = /^[a-f0-9]{12,32}$/;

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
  return null;
}

export function isHttpsRequest(request: NextRequest): boolean {
  const forwardedProto = request.headers.get("x-forwarded-proto");
  if (forwardedProto) {
    return forwardedProto.split(",")[0].trim().toLowerCase() === "https";
  }
  return request.nextUrl.protocol === "https:";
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
  let title = res.status === 403 ? "Access denied" : "Request could not be completed";
  let message =
    res.status === 403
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
