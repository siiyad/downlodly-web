import { NextResponse } from "next/server";
import {
  fetchBackendWithColdStartRetry,
  getBackendBaseUrl,
} from "@/lib/backend";

export const dynamic = "force-dynamic";

export async function GET(): Promise<NextResponse> {
  try {
    const res = await fetchBackendWithColdStartRetry(
      `${getBackendBaseUrl()}/api/health`,
      {
        method: "GET",
        cache: "no-store",
        timeoutMs: 12000,
        retryDelayMs: 1500,
      },
    );
    if (!res.ok) {
      return NextResponse.json({ status: "unavailable" }, { status: 503 });
    }
    return NextResponse.json(
      { status: "ok" },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json({ status: "unavailable" }, { status: 503 });
  }
}
