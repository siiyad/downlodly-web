"use client";

import {
  ArrowDownToLine,
  Check,
  History,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ThemeToggle } from "@/components/ThemeToggle";
import { checkAppUpdate, isHelperMode, triggerAppUpdate } from "@/lib/api";
import { DESKTOP_RELEASES_URL } from "@/lib/helper-config";
import type { AppUpdateCheckResponse } from "@/lib/types";

interface TopBarProps {
  historyCount: number;
  onOpenHistory: () => void;
  onResetHome: () => void;
}

export function TopBar({
  historyCount,
  onOpenHistory,
  onResetHome,
}: TopBarProps) {
  const helperMode = isHelperMode();
  const [updateOpen, setUpdateOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [triggering, setTriggering] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<AppUpdateCheckResponse | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const runCheck = useCallback(async (force: boolean) => {
    setChecking(true);
    setStatusNote(null);
    try {
      const res = await checkAppUpdate(force);
      setUpdateInfo(res);
    } catch {
      setStatusNote("Could not check for updates.");
    } finally {
      setChecking(false);
    }
  }, []);

  // Quietly check once after mount in Desktop/Helper mode so an update dot appears if newer version is live.
  useEffect(() => {
    if (!helperMode) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void checkAppUpdate(false)
        .then((res) => {
          if (active) setUpdateInfo(res);
        })
        .catch(() => undefined);
    }, 1500);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [helperMode]);

  useEffect(() => {
    if (!updateOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setUpdateOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setUpdateOpen(false);
    };
    document.addEventListener("mousedown", handleOutside);
    window.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      window.removeEventListener("keydown", handleKey);
    };
  }, [updateOpen]);

  function handleToggleUpdate() {
    const next = !updateOpen;
    setUpdateOpen(next);
    if (next && !updateInfo && !checking) {
      void runCheck(false);
    }
  }

  async function handleInstallUpdate() {
    setTriggering(true);
    setStatusNote(null);
    try {
      const res = await triggerAppUpdate();
      setStatusNote(res.message || "Opening updater...");
    } catch {
      setStatusNote("Use the tray icon → Check for Updates, or download below.");
    } finally {
      setTriggering(false);
    }
  }

  const hasUpdate = Boolean(updateInfo?.update_available && updateInfo?.latest_version);

  return (
    <header className="sticky top-0 z-30 h-14 bg-header backdrop-blur-md border-b border-border transition-colors duration-150">
      <div className="max-w-4xl mx-auto h-full px-4 sm:px-6 flex items-center justify-between gap-3">
        <a
          href="#top"
          onClick={(e) => {
            e.preventDefault();
            onResetHome();
          }}
          className="inline-flex items-center gap-2.5 text-ink no-underline rounded-lg py-1 pr-2 transition-opacity duration-150 hover:opacity-80"
          aria-label="Downlodly home"
        >
          <span
            className="w-8 h-8 rounded-lg bg-brand-mark-bg flex items-center justify-center shrink-0 border border-border/60"
            aria-hidden="true"
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none">
              <path
                d="M12 4.5V15.5"
                stroke="#FFFFFF"
                strokeWidth="2.25"
                strokeLinecap="round"
              />
              <path
                d="M7.75 11.75L12 16L16.25 11.75"
                stroke="#FFFFFF"
                strokeWidth="2.25"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d="M6.5 19.5H17.5"
                stroke="#60A5FA"
                strokeWidth="2.25"
                strokeLinecap="round"
              />
            </svg>
          </span>
          <span className="text-[15px] font-semibold tracking-tight text-ink">
            Downlodly
          </span>
        </a>

        <div className="flex items-center gap-1">
          {/* Updates control */}
          <div ref={menuRef} className="relative">
            <button
              type="button"
              onClick={handleToggleUpdate}
              aria-expanded={updateOpen}
              aria-label={
                hasUpdate
                  ? `Update available (v${updateInfo?.latest_version})`
                  : "Updates"
              }
              title={
                hasUpdate
                  ? `Update available: v${updateInfo?.latest_version}`
                  : "Check for updates"
              }
              className={`relative inline-flex items-center gap-1.5 h-9 rounded-lg border text-[13px] font-medium transition-[background-color,border-color,color] duration-150 cursor-pointer ${
                hasUpdate
                  ? "px-2.5 bg-success-soft border-success-border text-success-text"
                  : "w-9 justify-center bg-transparent border-transparent text-ink-2 hover:bg-surface hover:border-border hover:text-ink"
              }`}
            >
              {checking ? (
                <Loader2 size={16} aria-hidden="true" className="animate-spin" />
              ) : hasUpdate ? (
                <ArrowDownToLine size={15} aria-hidden="true" />
              ) : (
                <RefreshCw size={15} aria-hidden="true" />
              )}
              {hasUpdate ? (
                <span className="tabular-nums">v{updateInfo?.latest_version}</span>
              ) : null}
            </button>

            {updateOpen ? (
              <div
                role="dialog"
                aria-label="App updates"
                className="dl-reveal absolute right-0 mt-2 w-68 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-card p-3.5 shadow-[var(--shadow-pop)] space-y-3 z-40"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-semibold text-ink">
                    Updates
                  </span>
                  {updateInfo?.current_version ? (
                    <span className="text-[12px] text-muted tabular-nums">
                      v{updateInfo.current_version}
                    </span>
                  ) : null}
                </div>

                {checking && !updateInfo ? (
                  <p className="text-[13px] text-muted-strong flex items-center gap-2">
                    <Loader2 size={14} aria-hidden="true" className="animate-spin" />
                    <span>Checking…</span>
                  </p>
                ) : updateInfo?.error ? (
                  <p className="text-[13px] text-muted-strong">{updateInfo.error}</p>
                ) : hasUpdate ? (
                  <div className="space-y-2">
                    <p className="text-[13px] text-ink font-medium">
                      v{updateInfo?.latest_version} is available
                    </p>
                    {updateInfo?.notes ? (
                      <p className="text-[12px] text-muted-strong line-clamp-3 leading-relaxed">
                        {updateInfo.notes}
                      </p>
                    ) : null}
                  </div>
                ) : updateInfo ? (
                  <p className="text-[13px] text-success-text flex items-center gap-1.5">
                    <Check size={14} aria-hidden="true" />
                    <span>Up to date</span>
                  </p>
                ) : null}

                {statusNote ? (
                  <p className="text-[12px] text-muted-strong">{statusNote}</p>
                ) : null}

                <div className="flex items-center gap-2">
                  {hasUpdate ? (
                    updateInfo?.in_app_updater ? (
                      <button
                        type="button"
                        disabled={triggering}
                        onClick={() => void handleInstallUpdate()}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 min-h-[34px] px-3 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-60 text-accent-ink text-[13px] font-medium transition-colors duration-150 cursor-pointer"
                      >
                        {triggering ? (
                          <Loader2 size={13} aria-hidden="true" className="animate-spin" />
                        ) : (
                          <ArrowDownToLine size={13} aria-hidden="true" />
                        )}
                        <span>Update &amp; Restart</span>
                      </button>
                    ) : (
                      <a
                        href={updateInfo?.release_url || DESKTOP_RELEASES_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex-1 inline-flex items-center justify-center gap-1.5 min-h-[34px] px-3 rounded-lg bg-accent hover:bg-accent-hover text-accent-ink text-[13px] font-medium transition-colors duration-150 no-underline"
                      >
                        <ArrowDownToLine size={13} aria-hidden="true" />
                        <span>Download</span>
                      </a>
                    )
                  ) : null}

                  <button
                    type="button"
                    disabled={checking}
                    onClick={() => void runCheck(true)}
                    className={`${
                      hasUpdate ? "" : "flex-1"
                    } inline-flex items-center justify-center gap-1.5 min-h-[34px] px-3 rounded-lg border border-border bg-surface hover:bg-surface-hover disabled:opacity-60 text-[13px] font-medium text-ink-2 transition-colors duration-150 cursor-pointer`}
                  >
                    <RefreshCw
                      size={13}
                      aria-hidden="true"
                      className={checking ? "animate-spin" : ""}
                    />
                    <span>Check</span>
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          <ThemeToggle />

          <button
            type="button"
            onClick={onOpenHistory}
            className="inline-flex items-center gap-1.5 min-h-[36px] px-2.5 rounded-lg text-[14px] font-medium text-ink-2 bg-transparent border border-transparent hover:bg-surface hover:border-border hover:text-ink transition-[background-color,border-color,color] duration-150 cursor-pointer"
            aria-label={
              historyCount > 0
                ? `History (${historyCount})`
                : "History"
            }
          >
            <History size={16} aria-hidden="true" className="text-muted-strong" />
            <span className="hidden sm:inline">History</span>
            {historyCount > 0 ? (
              <span className="tabular-nums inline-flex items-center justify-center min-w-[20px] h-[20px] px-1 rounded-full text-[11px] font-semibold bg-surface-hover text-ink border border-border">
                {historyCount}
              </span>
            ) : null}
          </button>
        </div>
      </div>
    </header>
  );
}
