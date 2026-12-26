"use client";

import { History } from "lucide-react";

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
  return (
    <header className="sticky top-0 z-30 h-15 bg-white/92 backdrop-blur-md border-b border-[#e2e8f0]">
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
            className="w-8 h-8 rounded-lg bg-[#0f172a] flex items-center justify-center shrink-0"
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
          <span className="text-base font-semibold tracking-tight text-[#0f172a]">
            Downlodly
          </span>
        </a>

        <button
          type="button"
          onClick={onOpenHistory}
          className="inline-flex items-center gap-2 min-h-[38px] px-3 rounded-lg text-[15px] font-medium text-[#334155] bg-transparent border border-transparent hover:bg-[#f8fafc] hover:border-[#e2e8f0] hover:text-[#0f172a] transition-[background-color,border-color,color] duration-150 cursor-pointer"
          aria-label={
            historyCount > 0
              ? `Open history (${historyCount} saved)`
              : "Open history"
          }
        >
          <History size={17} aria-hidden="true" className="text-[#475569]" />
          <span>History</span>
          {historyCount > 0 ? (
            <span className="tabular-nums inline-flex items-center justify-center min-w-[22px] h-[22px] px-1.5 rounded-full text-xs font-semibold bg-[#f1f5f9] text-[#0f172a] border border-[#e2e8f0]">
              {historyCount}
            </span>
          ) : null}
        </button>
      </div>
    </header>
  );
}
