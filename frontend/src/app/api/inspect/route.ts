import { NextRequest, NextResponse } from "next/server";
import {
  cleanErrorJson,
  fetchBackendWithColdStartRetry,
  forwardBackendError,
  getBackendBaseUrl,
} from "@/lib/backend";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: NextRequest): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return cleanErrorJson(
      400,
      "INVALID_REQUEST",
      "Invalid request",
      "Provide a valid JSON payload with a media URL.",
    );
  }

  const parsed = body as { url?: unknown; include_playlist?: unknown };
  if (typeof parsed?.url !== "string" || !parsed.url.trim()) {
    return cleanErrorJson(
      400,
      "INVALID_URL_SYNTAX",
      "Invalid media URL",
      "Enter a complete public http:// or https:// media URL.",
    );
  }

  try {
    const upstream = await fetchBackendWithColdStartRetry(
      `${getBackendBaseUrl()}/api/probe`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: parsed.url.trim(),
          include_playlist: parsed.include_playlist !== false,
        }),
        cache: "no-store",
        timeoutMs: 48000,
        retryDelayMs: 2000,
        externalSignal: request.signal,
      },
    );

    if (!upstream.ok) {
      return await forwardBackendError(upstream);
    }

    const data = (await upstream.json()) as Record<string, unknown>;
    delete data.extractor;
    return NextResponse.json(data, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return cleanErrorJson(
      503,
      "SERVICE_UNAVAILABLE",
      "Media service temporarily unavailable",
      "Could not inspect this URL right now. Wait a moment and try again.",
    );
  }
}
