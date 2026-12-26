"use client";

import { ArrowDownToLine, History, Loader2, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { getDownloadUrl, isHelperMode } from "@/lib/api";
import { formatBytes, formatRelativeDate } from "@/lib/formatters";
import { isHistoryFileAvailable } from "@/lib/history";
import type { JobRecord } from "@/lib/types";

interface HistoryDrawerProps {
  isOpen: boolean;
  items: JobRecord[];
  jobTokens?: Record<string, string>;
  onDownloadHistoryItem?: (job: JobRecord) => Promise<void>;
  onClose: () => void;
  onRemoveItem: (jobId: string) => void;
  onClearAll: () => void;
}

export function HistoryDrawer({
  isOpen,
  items,
  jobTokens,
  onDownloadHistoryItem,
  onClose,
  onRemoveItem,
  onClearAll,
}: HistoryDrawerProps) {
  const helperMode = isHelperMode();
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    closeBtnRef.current?.focus();

    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-[#0f172a]/30 backdrop-blur-[4px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="history-drawer-title"
    >
      <aside
        className="dl-drawer-in w-full max-w-md h-full bg-white border-l border-[#e2e8f0] shadow-xl flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="h-15 px-5 border-b border-[#e2e8f0] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2">
            <h2
              id="history-drawer-title"
              className="text-base font-semibold text-[#0f172a]"
            >
              History
            </h2>
            {items.length > 0 ? (
              <span className="tabular-nums text-sm text-[#475569]">
                ({items.length})
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            {items.length > 0 ? (
              <button
                type="button"
                onClick={onClearAll}
                className="min-h-[34px] px-2.5 rounded-lg text-[13px] font-medium text-[#475569] hover:text-[#0f172a] hover:bg-[#f8fafc] transition-colors duration-150 cursor-pointer"
              >
                Clear all
              </button>
            ) : null}
            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              aria-label="Close history"
              className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-[#475569] hover:text-[#0f172a] hover:bg-[#f8fafc] transition-colors duration-150 cursor-pointer"
            >
              <X size={17} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {downloadError ? (
            <div
              role="alert"
              className="mb-3 rounded-xl border border-[#fecaca] bg-[#fef2f2] px-3.5 py-2.5 text-[13px] text-[#991b1b]"
            >
              {downloadError}
            </div>
          ) : null}
          {items.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center py-12 space-y-2">
              <History size={24} aria-hidden="true" className="text-[#94a3b8]" />
              <p className="text-[15px] font-medium text-[#334155]">
                No saved history yet
              </p>
              <p className="text-sm text-[#475569] max-w-[28ch] leading-relaxed">
                Recent downloads saved in this browser appear here as metadata only.
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-[#e2e8f0]">
              {items.map((item) => {
                const hasToken = Boolean(jobTokens?.[item.job_id]);
                const available =
                  isHistoryFileAvailable(item) && (!helperMode || hasToken);
                const sizeBytes = item.outputs?.[0]?.size_bytes;
                const isBusy = downloadingId === item.job_id;
                return (
                  <li key={item.job_id} className="py-3.5 first:pt-1 space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <p className="text-[15px] font-medium text-[#0f172a] truncate">
                          {item.title}
                        </p>
                        <p className="text-[13px] text-[#475569] tabular-nums">
                          {item.container.toUpperCase()}
                          {sizeBytes ? ` · ${formatBytes(sizeBytes)}` : ""}
                          {formatRelativeDate(item.created_at)
                            ? ` · ${formatRelativeDate(item.created_at)}`
                            : ""}
                        </p>
                      </div>

                      <button
                        type="button"
                        onClick={() => onRemoveItem(item.job_id)}
                        aria-label={`Remove ${item.title} from history`}
                        className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-[#64748b] hover:text-[#b91c1c] hover:bg-[#fef2f2] transition-colors duration-150 shrink-0 cursor-pointer"
                      >
                        <Trash2 size={15} aria-hidden="true" />
                      </button>
                    </div>

                    {available ? (
                      helperMode ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            if (!onDownloadHistoryItem) return;
                            setDownloadError(null);
                            setDownloadingId(item.job_id);
                            void onDownloadHistoryItem(item)
                              .catch((err) => {
                                setDownloadError(
                                  err instanceof Error
                                    ? err.message
                                    : "Could not prepare download ticket.",
                                );
                              })
                              .finally(() => {
                                setDownloadingId((prev) =>
                                  prev === item.job_id ? null : prev,
                                );
                              });
                          }}
                          className="inline-flex items-center gap-1.5 min-h-[34px] px-3 rounded-lg bg-[#f8fafc] border border-[#e2e8f0] hover:bg-[#eff6ff] hover:border-[#bfdbfe] hover:text-[#1d4ed8] disabled:opacity-60 text-[13px] font-medium text-[#0f172a] transition-colors duration-150 cursor-pointer disabled:cursor-not-allowed"
                        >
                          {isBusy ? (
                            <Loader2 size={14} aria-hidden="true" className="animate-spin" />
                          ) : (
                            <ArrowDownToLine size={14} aria-hidden="true" />
                          )}
                          <span>{isBusy ? "Preparing..." : "Save File"}</span>
                        </button>
                      ) : (
                        <a
                          href={getDownloadUrl(
                            item.job_id,
                            item.outputs.length > 1,
                          )}
                          download
                          className="inline-flex items-center gap-1.5 min-h-[34px] px-3 rounded-lg bg-[#f8fafc] border border-[#e2e8f0] hover:bg-[#eff6ff] hover:border-[#bfdbfe] hover:text-[#1d4ed8] text-[13px] font-medium text-[#0f172a] transition-colors duration-150 no-underline"
                        >
                          <ArrowDownToLine size={14} aria-hidden="true" />
                          <span>Save File</span>
                        </a>
                      )
                    ) : (
                      <span className="inline-block text-[13px] text-[#475569]">
                        {item.status === "completed"
                          ? "Saved to device"
                          : item.status === "failed"
                            ? "Failed"
                            : "Cancelled"}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>
    </div>
  );
}
