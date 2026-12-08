import { NextRequest, NextResponse } from "next/server";
import {
  cleanErrorJson,
  fetchBackendWithColdStartRetry,
  forwardBackendError,
  getBackendBaseUrl,
  isValidJobId,
  readJobAuthFromRequest,
  sanitizeJobPayload,
} from "@/lib/backend";

export const dynamic = "force-dynamic";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
  if (!isValidJobId(id)) {
    return cleanErrorJson(404, "NOT_FOUND", "Job not found", "Job not found.");
  }

  const auth = readJobAuthFromRequest(request, id);
  if (!auth) {
    return cleanErrorJson(403, "FORBIDDEN", "Access denied", "Unauthorized job access.");
  }

  try {
    const upstream = await fetchBackendWithColdStartRetry(
      `${getBackendBaseUrl(auth.target)}/api/jobs/${id}/cancel`,
      {
        method: "POST",
        headers: { "X-Job-Token": auth.token },
        cache: "no-store",
        timeoutMs: 15000,
        retryDelayMs: 1500,
        externalSignal: request.signal,
      },
    );

    if (!upstream.ok) {
      return await forwardBackendError(upstream);
    }

    const data = (await upstream.json()) as Record<string, unknown>;
    return NextResponse.json(sanitizeJobPayload(data), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return cleanErrorJson(
      503,
      "SERVICE_UNAVAILABLE",
      "Service temporarily unavailable",
      "Could not cancel job.",
    );
  }
}
