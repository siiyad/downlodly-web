import { NextRequest } from "next/server";
import {
  cleanErrorJson,
  fetchBackendWithColdStartRetry,
  forwardBackendError,
  getBackendBaseUrl,
  isHttpsRequest,
  isValidJobId,
  jobCookieName,
  readJobTokenFromRequest,
} from "@/lib/backend";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;
  if (!isValidJobId(id)) {
    return cleanErrorJson(404, "NOT_FOUND", "Job not found", "Job not found.");
  }

  const token = readJobTokenFromRequest(request, id);
  if (!token) {
    return cleanErrorJson(403, "FORBIDDEN", "Access denied", "Unauthorized job access.");
  }

  const bundle = request.nextUrl.searchParams.get("bundle");
  const suffix = bundle === "zip" ? "?bundle=zip" : "";

  try {
    const upstream = await fetchBackendWithColdStartRetry(
      `${getBackendBaseUrl()}/api/jobs/${id}/download${suffix}`,
      {
        method: "GET",
        headers: { "X-Job-Token": token },
        cache: "no-store",
        timeoutMs: 30000,
        retryDelayMs: 1500,
        externalSignal: request.signal,
      },
    );

    if (!upstream.ok || !upstream.body) {
      const errorRes = await forwardBackendError(upstream);
      if (upstream.status === 410) {
        errorRes.cookies.set(jobCookieName(id), "", {
          httpOnly: true,
          sameSite: "lax",
          secure: isHttpsRequest(request),
          path: `/api/jobs/${id}`,
          maxAge: 0,
        });
      }
      return errorRes;
    }

    const headers = new Headers();
    headers.set(
      "Content-Type",
      upstream.headers.get("content-type") || "application/octet-stream",
    );
    const disposition = upstream.headers.get("content-disposition");
    if (disposition) headers.set("Content-Disposition", disposition);
    const length = upstream.headers.get("content-length");
    if (length) headers.set("Content-Length", length);
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Content-Type-Options", "nosniff");

    return new Response(upstream.body, {
      status: 200,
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
