import { NextRequest } from "next/server";
import {
  buildStreamingProxyHeaders,
  cleanErrorJson,
  fetchBackendWithColdStartRetry,
  forwardBackendError,
  getBackendBaseUrl,
  isHttpsRequest,
  isValidJobId,
  jobBackendCookieName,
  jobCookieName,
  readJobAuthFromRequest,
} from "@/lib/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

async function handleDownloadProxy(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
  method: "GET" | "HEAD",
): Promise<Response> {
  const { id } = await params;
  if (!isValidJobId(id)) {
    return cleanErrorJson(404, "NOT_FOUND", "Job not found", "Job not found.");
  }

  const auth = readJobAuthFromRequest(request, id);
  if (!auth) {
    return cleanErrorJson(403, "FORBIDDEN", "Access denied", "Unauthorized job access.");
  }

  const bundle = request.nextUrl.searchParams.get("bundle");
  const suffix = bundle === "zip" ? "?bundle=zip" : "";
  const forwardHeaders: Record<string, string> = { "X-Job-Token": auth.token };
  const rangeHeader = request.headers.get("range");
  if (method === "GET" && rangeHeader) {
    forwardHeaders["Range"] = rangeHeader;
  }

  try {
    const upstream = await fetchBackendWithColdStartRetry(
      `${getBackendBaseUrl(auth.target)}/api/jobs/${id}/download${suffix}`,
      {
        method,
        headers: forwardHeaders,
        cache: "no-store",
        timeoutMs: 300000,
        retryDelayMs: 1500,
        externalSignal: request.signal,
      },
    );

    if (upstream.status === 416) {
      const headers = buildStreamingProxyHeaders(upstream, {
        defaultAcceptRanges: true,
      });
      return new Response(null, {
        status: 416,
        headers,
      });
    }

    if (!upstream.ok || (method === "GET" && !upstream.body)) {
      const errorRes = await forwardBackendError(upstream);
      if (upstream.status === 410) {
        const secure = isHttpsRequest(request);
        errorRes.cookies.set(jobCookieName(id), "", {
          httpOnly: true,
          sameSite: "lax",
          secure,
          path: `/api/jobs/${id}`,
          maxAge: 0,
        });
        errorRes.cookies.set(jobBackendCookieName(id), "", {
          httpOnly: true,
          sameSite: "lax",
          secure,
          path: `/api/jobs/${id}`,
          maxAge: 0,
        });
      }
      return errorRes;
    }

    const headers = buildStreamingProxyHeaders(upstream, {
      defaultAcceptRanges: true,
      fallbackFilename: bundle === "zip" ? `downlodly-${id}.zip` : `downlodly-${id}`,
    });

    if (method === "HEAD") {
      return new Response(null, {
        status: upstream.status,
        headers,
      });
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  } catch {
    return cleanErrorJson(
      503,
      "SERVICE_UNAVAILABLE",
      "Service temporarily unavailable",
      "Could not download output file right now.",
    );
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  return handleDownloadProxy(request, context, "GET");
}

export async function HEAD(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  return handleDownloadProxy(request, context, "HEAD");
}
