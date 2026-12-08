import { NextRequest, NextResponse } from "next/server";
import {
  cleanErrorJson,
  fetchBackendWithFailover,
  forwardBackendError,
  isHttpsRequest,
  jobBackendCookieName,
  jobCookieName,
  wrapJobTokenWithTarget,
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
    const { response: upstream, target } = await fetchBackendWithFailover(
      "/api/jobs",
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

    const boundToken = created.access_token
      ? wrapJobTokenWithTarget(created.access_token, target)
      : created.access_token;

    const response = NextResponse.json(
      {
        job_id: created.job_id,
        access_token: boundToken,
        status: created.status,
        created_at: created.created_at,
        events_url: `/api/jobs/${created.job_id}/events`,
        download_url: `/api/jobs/${created.job_id}/download`,
      },
      { status: 202, headers: { "Cache-Control": "no-store" } },
    );

    if (boundToken && created.job_id) {
      const secure = isHttpsRequest(request);
      response.cookies.set(jobCookieName(created.job_id), boundToken, {
        httpOnly: true,
        sameSite: "lax",
        secure,
        path: `/api/jobs/${created.job_id}`,
        maxAge: 7200,
      });
      response.cookies.set(jobBackendCookieName(created.job_id), target, {
        httpOnly: true,
        sameSite: "lax",
        secure,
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
