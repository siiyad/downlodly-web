import { NextRequest, NextResponse } from "next/server";
import {
  cleanErrorJson,
  fetchBackendWithFailover,
  forwardBackendError,
} from "@/lib/backend";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(request: NextRequest): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return cleanErrorJson(
      400,
      "INVALID_REQUEST",
      "Invalid request",
      "Provide a valid JSON payload with title and artist fields.",
    );
  }

  const parsed = body as {
    title?: unknown;
    artist?: unknown;
    duration_seconds?: unknown;
    custom_query?: unknown;
    limit?: unknown;
  };
  if (typeof parsed?.title !== "string" || !parsed.title.trim()) {
    return cleanErrorJson(
      400,
      "INVALID_REQUEST",
      "Invalid track title",
      "Provide a track title to search open audio sources.",
    );
  }

  try {
    const { response: upstream } = await fetchBackendWithFailover(
      "/api/spotify/match",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: parsed.title.trim().slice(0, 240),
          artist: typeof parsed.artist === "string" ? parsed.artist.trim().slice(0, 240) : "",
          duration_seconds:
            typeof parsed.duration_seconds === "number" && Number.isFinite(parsed.duration_seconds)
              ? parsed.duration_seconds
              : null,
          custom_query:
            typeof parsed.custom_query === "string" && parsed.custom_query.trim()
              ? parsed.custom_query.trim().slice(0, 240)
              : null,
          limit:
            typeof parsed.limit === "number" && Number.isFinite(parsed.limit)
              ? Math.max(1, Math.min(8, Math.round(parsed.limit)))
              : 5,
        }),
        cache: "no-store",
        timeoutMs: 28000,
        retryDelayMs: 1500,
        externalSignal: request.signal,
      },
    );

    if (!upstream.ok) {
      return await forwardBackendError(upstream);
    }

    const data = await upstream.json();
    return NextResponse.json(data, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return cleanErrorJson(
      503,
      "SERVICE_UNAVAILABLE",
      "Match service temporarily unavailable",
      "Could not search open audio sources right now. Please try again shortly.",
    );
  }
}
