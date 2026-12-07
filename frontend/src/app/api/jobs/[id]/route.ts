import { NextRequest, NextResponse } from "next/server";
import {
  cleanErrorJson,
  fetchBackendWithColdStartRetry,
  forwardBackendError,
  getBackendBaseUrl,
  isHttpsRequest,
  isValidJobId,
  jobCookieName,
  readJobTokenFromRequest,
  sanitizeJobPayload,
} from "@/lib/backend";

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
  if (!isValidJobId(id)) {
    return cleanErrorJson(404, "NOT_FOUND", "Job not found", "Job not found.");
  }

  const token = readJobTokenFromRequest(request, id);
  if (!token) {
    return cleanErrorJson(403, "FORBIDDEN", "Access denied", "Unauthorized job access.");
  }

  try {
    const upstream = await fetchBackendWithColdStartRetry(
      `${getBackendBaseUrl()}/api/jobs/${id}`,
      {
        method: "GET",
        headers: { "X-Job-Token": token },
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
      "Could not retrieve job status.",
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
  if (!isValidJobId(id)) {
    return cleanErrorJson(404, "NOT_FOUND", "Job not found", "Job not found.");
  }

  const token = readJobTokenFromRequest(request, id);
  if (!token) {
    return cleanErrorJson(403, "FORBIDDEN", "Access denied", "Unauthorized job access.");
  }

  try {
    const upstream = await fetchBackendWithColdStartRetry(
      `${getBackendBaseUrl()}/api/jobs/${id}`,
      {
        method: "DELETE",
        headers: { "X-Job-Token": token },
        cache: "no-store",
        timeoutMs: 15000,
        retryDelayMs: 1500,
        externalSignal: request.signal,
      },
    );

    if (!upstream.ok) {
      return await forwardBackendError(upstream);
    }

    const response = NextResponse.json({ deleted: true });
    response.cookies.set(jobCookieName(id), "", {
      httpOnly: true,
      sameSite: "lax",
      secure: isHttpsRequest(request),
      path: `/api/jobs/${id}`,
      maxAge: 0,
    });
    return response;
  } catch {
    return cleanErrorJson(
      503,
      "SERVICE_UNAVAILABLE",
      "Service temporarily unavailable",
      "Could not remove job.",
    );
  }
}
