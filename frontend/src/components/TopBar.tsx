"use client";

import { Activity, AlertTriangle, Server, SlidersHorizontal } from "lucide-react";
import type { HealthResponse } from "@/lib/types";

interface TopBarProps {
  apiBaseUrl: string;
  health: HealthResponse | null;
  healthError: string | null;
  activeCount: number;
  onOpenSettings: () => void;
}

export function TopBar({
  apiBaseUrl,
  health,
  healthError,
  activeCount,
  onOpenSettings,
}: TopBarProps) {
  const isLocal = apiBaseUrl.includes("localhost") || apiBaseUrl.includes("127.0.0.1");

  return (
    <header className="rim-header">
      <div className="container rim-header-inner">
        <div className="flex items-center gap-4 min-w-0">
          <a href="#intake" className="rim-wordmark" aria-label="Downlodly home">
            <span>Downlodly</span>
          </a>
          <span
            className="hidden sm:inline-block text-sm"
            style={{ color: "var(--color-muted)" }}
          >
            Open stream extractor
          </span>
        </div>

        <div className="flex items-center gap-3">
          <div
            className="hidden md:flex items-center gap-2 text-xs px-2.5 py-1.5"
            style={{
              background: "var(--color-paper-2)",
              border: "1px solid var(--color-rule)",
              color: healthError
                ? "var(--color-error)"
                : health
                  ? "var(--color-ink-2)"
                  : "var(--color-muted)",
            }}
          >
            {healthError ? (
              <AlertTriangle size={14} aria-hidden="true" />
            ) : (
              <Activity size={14} aria-hidden="true" style={{ color: "var(--color-accent-2)" }} />
            )}
            <span>
              {healthError
                ? "Worker offline"
                : health
                  ? `FFmpeg ${health.ffmpeg_version} / yt-dlp ${health.yt_dlp_version}`
                  : "Checking worker"}
            </span>
          </div>

          <div
            className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rim-measure"
            style={{
              background: "var(--color-paper-2)",
              border: "1px solid var(--color-rule)",
              color: activeCount > 0 ? "var(--color-accent)" : "var(--color-muted)",
            }}
            aria-label={`${activeCount} active jobs`}
          >
            <span>{activeCount} active</span>
          </div>

          <button
            type="button"
            className="rim-btn rim-btn-sm"
            onClick={onOpenSettings}
            aria-label="Configure worker backend URL"
          >
            <Server size={14} aria-hidden="true" />
            <span className="hidden sm:inline">{isLocal ? "Local worker" : "Remote worker"}</span>
            <SlidersHorizontal size={13} aria-hidden="true" />
          </button>
        </div>
      </div>
    </header>
  );
}
