import { NextRequest } from "next/server";
import {
  buildStreamingProxyHeaders,
  cleanErrorJson,
  fetchBackendWithColdStartRetry,
  forwardBackendError,
  getBackendBaseUrl,
} from "@/lib/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request: NextRequest): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return cleanErrorJson(
      400,
      "INVALID_REQUEST",
      "Invalid request",
      "Provide a valid JSON payload for direct streaming.",
    );
  }

  const parsed = body as { url?: unknown };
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
      `${getBackendBaseUrl()}/api/stream-download`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(parsed),
        cache: "no-store",
        timeoutMs: 45000,
        retryDelayMs: 1500,
        externalSignal: request.signal,
      },
    );

    if (!upstream.ok || !upstream.body) {
      return await forwardBackendError(upstream);
    }

    const headers = buildStreamingProxyHeaders(upstream, {
      fallbackFilename: "downlodly-media",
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
      "Could not stream this media right now. Try again in a moment.",
    );
  }
}
