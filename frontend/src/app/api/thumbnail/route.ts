import { NextRequest, NextResponse } from "next/server";
import { getBackendBaseUrl } from "@/lib/backend";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<Response> {
  const rawUrl = request.nextUrl.searchParams.get("url")?.trim();
  if (!rawUrl || !/^https?:\/\/\S+$/i.test(rawUrl) || rawUrl.length > 2048) {
    return new NextResponse(null, { status: 400 });
  }

  try {
    const upstream = await fetch(
      `${getBackendBaseUrl()}/api/thumbnail?url=${encodeURIComponent(rawUrl)}`,
      {
        method: "GET",
        signal: AbortSignal.timeout(12000),
      },
    );

    if (!upstream.ok || !upstream.body) {
      return new NextResponse(null, { status: upstream.status || 404 });
    }

    const ctype = upstream.headers.get("content-type") || "image/jpeg";
    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": ctype,
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return new NextResponse(null, { status: 502 });
  }
}
