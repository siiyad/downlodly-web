import { NextRequest } from "next/server";
import {
  buildStreamingProxyHeaders,
  cleanErrorJson,
  fetchBackendWithColdStartRetry,
  forwardBackendError,
  getBackendBaseUrl,
  isValidJobId,
  readJobAuthFromRequest,
} from "@/lib/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;
  if (!isValidJobId(id)) {
    return cleanErrorJson(404, "NOT_FOUND", "Job not found", "Job not found.");
  }

  const auth = readJobAuthFromRequest(request, id);
  if (!auth) {
    return cleanErrorJson(403, "FORBIDDEN", "Access denied", "Unauthorized job access.");
  }

  const relPath = request.nextUrl.searchParams.get("path");
  if (!relPath || relPath.length > 400) {
    return cleanErrorJson(400, "INVALID_PATH", "Invalid request", "File path is required.");
  }

  const forwardHeaders: Record<string, string> = { "X-Job-Token": auth.token };
  const rangeHeader = request.headers.get("range");
  if (rangeHeader) {
    forwardHeaders["Range"] = rangeHeader;
  }

  try {
    const upstream = await fetchBackendWithColdStartRetry(
      `${getBackendBaseUrl(auth.target)}/api/jobs/${id}/file?path=${encodeURIComponent(relPath)}`,
      {
        method: "GET",
        headers: forwardHeaders,
        cache: "no-store",
        timeoutMs: 300000,
        retryDelayMs: 1500,
        externalSignal: request.signal,
      },
    );

    if (!upstream.ok || !upstream.body) {
      return await forwardBackendError(upstream);
    }

    const headers = buildStreamingProxyHeaders(upstream, {
      defaultAcceptRanges: true,
    });

    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  } catch {
    return cleanErrorJson(
      503,
      "SERVICE_UNAVAILABLE",
      "Service temporarily unavailable",
      "Could not retrieve output file right now.",
    );
  }
}
