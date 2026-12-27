import { NextRequest, NextResponse } from "next/server";
import { fetchBackendWithFailover } from "@/lib/backend";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const force = request.nextUrl.searchParams.get("force") === "1" ? "?force=1" : "";
  try {
    const { response: upstream } = await fetchBackendWithFailover(
      `/api/app/update-check${force}`,
      {
        method: "GET",
        cache: "no-store",
        timeoutMs: 10000,
        retryDelayMs: 1000,
        externalSignal: request.signal,
      },
    );
    if (!upstream.ok) {
      return NextResponse.json(
        {
          current_version: "1.0.4",
          latest_version: null,
          update_available: false,
          release_url: "https://github.com/siiyad/downlodly-web/releases/latest",
          in_app_updater: false,
          error: "Could not check for updates right now.",
        },
        { status: 200, headers: { "Cache-Control": "no-store" } },
      );
    }
    const data = await upstream.json();
    return NextResponse.json(data, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return NextResponse.json(
      {
        current_version: "1.0.4",
        latest_version: null,
        update_available: false,
        release_url: "https://github.com/siiyad/downlodly-web/releases/latest",
        in_app_updater: false,
        error: "Could not check for updates right now.",
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  }
}
