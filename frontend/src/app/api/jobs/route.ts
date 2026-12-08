import { NextRequest, NextResponse } from "next/server";
import {
  cleanErrorJson,
  fetchBackendWithColdStartRetry,
  forwardBackendError,
  getBackendBaseUrl,
  isHttpsRequest,
  jobCookieName,
} from "@/lib/backend";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(): Promise<NextResponse> {
  return cleanErrorJson(
    403,
    "FORBIDDEN",
    "Access denied",
    "Job listing is disabled.",
  );
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return cleanErrorJson(
      400,
      "INVALID_REQUEST",
      "Invalid request",
      "Provide a valid JSON job payload.",
    );
  }

  const sanitizedBody = { ...(body as Record<string, unknown>) };
  delete sanitizedBody.cookies_txt;

  try {
    const upstream = await fetchBackendWithColdStartRetry(
      `${getBackendBaseUrl()}/api/jobs`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(sanitizedBody),
        cache: "no-store",
        timeoutMs: 22000,
        retryDelayMs: 2000,
        externalSignal: request.signal,
      },
    );

    if (!upstream.ok) {
      return await forwardBackendError(upstream);
    }

    const created = (await upstream.json()) as {
      job_id: string;
      access_token: string;
      status: string;
      created_at: string;
    };

    const response = NextResponse.json(
      {
        job_id: created.job_id,
        access_token: created.access_token,
        status: created.status,
        created_at: created.created_at,
        events_url: `/api/jobs/${created.job_id}/events`,
        download_url: `/api/jobs/${created.job_id}/download`,
      },
      { status: 202, headers: { "Cache-Control": "no-store" } },
    );

    if (created.access_token && created.job_id) {
      response.cookies.set(jobCookieName(created.job_id), created.access_token, {
        httpOnly: true,
        sameSite: "lax",
        secure: isHttpsRequest(request),
        path: `/api/jobs/${created.job_id}`,
        maxAge: 7200,
      });
    }

    return response;
  } catch {
    return cleanErrorJson(
      503,
      "SERVICE_UNAVAILABLE",
      "Media service temporarily unavailable",
      "Could not start this download right now. Please try again shortly.",
    );
  }
}
