import { NextRequest, NextResponse } from "next/server";
import {
  cleanErrorJson,
  fetchBackendWithFailover,
} from "@/lib/backend";

export const dynamic = "force-dynamic";
export const maxDuration = 20;

export async function GET(request: NextRequest): Promise<Response> {
  const url = request.nextUrl.searchParams.get("url") || "";
  if (!url || !url.startsWith("https://p.scdn.co/mp3-preview/")) {
    return cleanErrorJson(
      400,
      "INVALID_PREVIEW_URL",
      "Invalid preview URL",
      "Only official Spotify MP3 preview links are supported.",
    );
  }

  try {
    const { response: upstream } = await fetchBackendWithFailover(
      `/api/spotify/preview?url=${encodeURIComponent(url)}`,
      {
        method: "GET",
        cache: "no-store",
        timeoutMs: 15000,
        retryDelayMs: 1000,
        externalSignal: request.signal,
      },
    );
    if (!upstream.ok) {
      return new NextResponse(null, { status: upstream.status });
    }
    const buf = await upstream.arrayBuffer();
    return new NextResponse(buf, {
      status: 200,
      headers: {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "private, max-age=3600",
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return new NextResponse(null, { status: 502 });
  }
}
