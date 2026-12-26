"use client";

import { ChevronDown, History } from "lucide-react";
import { useEffect, useRef, useState } from "react";

interface TopBarHelperMenu {
  port: number;
  sameOrigin: boolean;
  ytdlpVersion?: string | null;
  saveDirName?: string | null;
  onDisconnect: () => void;
}

interface TopBarProps {
  historyCount: number;
  onOpenHistory: () => void;
  onResetHome: () => void;
  helperMenu?: TopBarHelperMenu | null;
}

export function TopBar({
  historyCount,
  onOpenHistory,
  onResetHome,
  helperMenu = null,
}: TopBarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen || !helperMenu) return;

    const handlePointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [helperMenu, menuOpen]);

  return (
    <header className="sticky top-0 z-30 h-14 bg-white/90 backdrop-blur-md border-b border-[#e2e8f0]">
      <div className="max-w-4xl mx-auto h-full px-4 sm:px-6 flex items-center justify-between gap-4">
        <a
          href="#top"
          onClick={(e) => {
            e.preventDefault();
            onResetHome();
          }}
          className="inline-flex items-center gap-2.5 text-[#0f172a] no-underline rounded-lg py-1 pr-2 transition-opacity duration-150 hover:opacity-80"
          aria-label="Downlodly home"
        >
          <span
            className="w-7 h-7 rounded-lg bg-[#0f172a] flex items-center justify-center shrink-0"
            aria-hidden="true"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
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
          <span className="text-[15px] font-semibold tracking-tight text-[#0f172a]">
            Downlodly
          </span>
        </a>

        <div className="flex items-center gap-1.5">
          {helperMenu ? (
            <div ref={menuRef} className="relative">
              <button
                type="button"
                aria-expanded={menuOpen}
                aria-haspopup="menu"
                aria-label="Desktop helper connection menu"
                title={
                  helperMenu.saveDirName
                    ? `Connected · Save folder: ${helperMenu.saveDirName}`
                    : "Desktop helper connected"
                }
                onClick={() => setMenuOpen((prev) => !prev)}
                className="inline-flex items-center gap-1.5 min-h-[36px] px-2.5 rounded-lg text-xs font-medium text-[#334155] bg-transparent border border-transparent hover:bg-[#f8fafc] hover:border-[#e2e8f0] hover:text-[#0f172a] transition-[background-color,border-color,color] duration-150 cursor-pointer"
              >
                <span
                  className="w-2 h-2 rounded-full bg-[#15803d] shrink-0"
                  aria-hidden="true"
                />
                <span className="hidden sm:inline">Connected</span>
                <ChevronDown
                  size={13}
                  aria-hidden="true"
                  className={`text-[#64748b] transition-transform duration-150 ${
                    menuOpen ? "rotate-180" : ""
                  }`}
                />
              </button>

              {menuOpen ? (
                <div
                  role="menu"
                  aria-label="Desktop helper details"
                  className="dl-reveal absolute right-0 mt-1.5 w-60 rounded-xl border border-[#e2e8f0] bg-white p-3 shadow-lg space-y-2.5 z-40"
                >
                  <div className="space-y-1">
                    <p className="text-xs font-semibold text-[#0f172a]">
                      Desktop helper connected
                    </p>
                    <p className="text-[11px] font-mono text-[#64748b] tabular-nums">
                      {helperMenu.sameOrigin
                        ? "same-origin"
                        : `127.0.0.1:${helperMenu.port}`}
                      {helperMenu.ytdlpVersion
                        ? ` · yt-dlp ${helperMenu.ytdlpVersion}`
                        : ""}
                    </p>
                    {helperMenu.saveDirName ? (
                      <p className="text-[11px] text-[#64748b] truncate">
                        Save folder:{" "}
                        <span className="font-mono text-[#334155]">
                          {helperMenu.saveDirName}
                        </span>
                      </p>
                    ) : null}
                  </div>
                  <div className="pt-2 border-t border-[#e2e8f0]">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        helperMenu.onDisconnect();
                      }}
                      className="w-full text-left text-xs font-medium text-[#475569] hover:text-[#b91c1c] rounded-lg px-2 py-1.5 hover:bg-[#fef2f2] transition-colors duration-150 cursor-pointer"
                    >
                      Disconnect helper
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          <button
            type="button"
            onClick={onOpenHistory}
            className="inline-flex items-center gap-2 min-h-[36px] px-3 rounded-lg text-sm font-medium text-[#334155] bg-transparent border border-transparent hover:bg-[#f8fafc] hover:border-[#e2e8f0] hover:text-[#0f172a] transition-[background-color,border-color,color] duration-150 cursor-pointer"
            aria-label={
              historyCount > 0
                ? `Open history (${historyCount} saved)`
                : "Open history"
            }
          >
            <History size={16} aria-hidden="true" className="text-[#475569]" />
            <span>History</span>
            {historyCount > 0 ? (
              <span className="tabular-nums inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-[11px] font-semibold bg-[#f1f5f9] text-[#0f172a] border border-[#e2e8f0]">
                {historyCount}
              </span>
            ) : null}
          </button>
        </div>
      </div>
    </header>
  );
}
