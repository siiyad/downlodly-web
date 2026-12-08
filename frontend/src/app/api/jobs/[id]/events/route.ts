import { NextRequest } from "next/server";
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
export const maxDuration = 60;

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

  try {
    const upstream = await fetchBackendWithColdStartRetry(
      `${getBackendBaseUrl(auth.target)}/api/jobs/${id}/events`,
      {
        method: "GET",
        headers: {
          "X-Job-Token": auth.token,
          Accept: "text/event-stream",
        },
        cache: "no-store",
        timeoutMs: 55000,
        retryDelayMs: 1500,
        externalSignal: request.signal,
      },
    );

    if (!upstream.ok || !upstream.body) {
      return await forwardBackendError(upstream);
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buffer = "";

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) {
              if (buffer.length > 0) {
                controller.enqueue(encoder.encode(sanitizeSseChunk(buffer)));
                buffer = "";
              }
              controller.close();
              return;
            }
            buffer += decoder.decode(value, { stream: true });
            const boundary = buffer.lastIndexOf("\n");
            if (boundary !== -1) {
              const ready = buffer.slice(0, boundary + 1);
              buffer = buffer.slice(boundary + 1);
              controller.enqueue(encoder.encode(sanitizeSseChunk(ready)));
              return;
            }
          }
        } catch {
          controller.close();
        }
      },
      async cancel() {
        await reader.cancel().catch(() => undefined);
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  } catch {
    return cleanErrorJson(
      503,
      "SERVICE_UNAVAILABLE",
      "Service temporarily unavailable",
      "Could not subscribe to job progress.",
    );
  }
}

function sanitizeSseChunk(chunk: string): string {
  return chunk
    .split("\n")
    .map((line) => {
      if (!line.startsWith("data:")) return line;
      const jsonText = line.slice(5).trim();
      if (!jsonText) return line;
      try {
        const parsed = JSON.parse(jsonText) as Record<string, unknown>;
        return `data: ${JSON.stringify(sanitizeJobPayload(parsed))}`;
      } catch {
        return line;
      }
    })
    .join("\n");
}
