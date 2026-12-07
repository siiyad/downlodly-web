"use client";

import { Download, Moon, Settings, Sun } from "lucide-react";
import type { ThemeMode } from "@/lib/types";

interface TopBarProps {
  engineState: "ready" | "waking" | "offline";
  theme: ThemeMode;
  onToggleTheme: () => void;
  activeCount: number;
  totalCount: number;
  onOpenDownloads: () => void;
  onOpenSettings: () => void;
}

export function TopBar({
  engineState,
  theme,
  onToggleTheme,
  activeCount,
  totalCount,
  onOpenDownloads,
  onOpenSettings,
}: TopBarProps) {
  const statusLabel =
    engineState === "ready"
      ? "Engine Ready"
      : engineState === "waking"
        ? "Waking Engine..."
        : "Engine Offline";

  const beaconClass =
    engineState === "ready"
      ? "studio-status-beacon studio-status-beacon--ready"
      : engineState === "waking"
        ? "studio-status-beacon studio-status-beacon--waking"
        : "studio-status-beacon studio-status-beacon--offline";

  const badgeCount = activeCount > 0 ? activeCount : totalCount;

  return (
    <header className="studio-header">
      <div className="container studio-header-inner">
        <a href="#intake" className="studio-wordmark shrink-0" aria-label="Downlodly home">
          <span className="studio-logo-badge" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
              <path
                d="M12 2.5L20.5 7.5V16.5L12 21.5L3.5 16.5V7.5L12 2.5Z"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinejoin="round"
                style={{ color: "var(--color-accent-text)" }}
              />
              <path
                d="M12 2.5L20.5 7.5L12 12.5L3.5 7.5L12 2.5Z"
                fill="currentColor"
                style={{ color: "var(--color-accent)" }}
              />
              <path
                d="M12 12.5V21.5"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                style={{ color: "var(--color-accent-text)" }}
              />
            </svg>
          </span>
          <span className="text-base sm:text-xl">Downlodly</span>
        </a>

        <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
          <div className="studio-status-pill whitespace-nowrap" role="status" aria-live="polite">
            <span className={beaconClass} aria-hidden="true" />
            <span className="hidden sm:inline">{statusLabel}</span>
            <span className="sm:hidden">
              {engineState === "ready" ? "Ready" : engineState === "waking" ? "Waking" : "Offline"}
            </span>
          </div>

          <button
            type="button"
            className="studio-icon-btn"
            onClick={onToggleTheme}
            aria-label={
              theme === "dark" ? "Switch to light theme" : "Switch to dark theme"
            }
            title={theme === "dark" ? "Light theme" : "Dark theme"}
          >
            {theme === "dark" ? (
              <Sun size={18} aria-hidden="true" />
            ) : (
              <Moon size={18} aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            className="studio-icon-btn"
            onClick={onOpenDownloads}
            aria-label={`Downloads and history (${badgeCount})`}
            title="Downloads & History"
          >
            <Download size={18} aria-hidden="true" />
            {badgeCount > 0 ? (
              <span
                className="studio-mono absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full text-[10px] font-bold flex items-center justify-center"
                style={{
                  background:
                    activeCount > 0
                      ? "var(--color-accent)"
                      : "var(--color-surface-track)",
                  color:
                    activeCount > 0
                      ? "var(--color-accent-ink)"
                      : "var(--color-ink)",
                }}
              >
                {badgeCount}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            className="studio-icon-btn"
            onClick={onOpenSettings}
            aria-label="Open studio settings"
            title="Settings"
          >
            <Settings size={18} aria-hidden="true" />
          </button>
        </div>
      </div>
    </header>
  );
}
