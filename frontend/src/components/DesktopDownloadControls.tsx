"use client";

import { Check, ChevronDown, Download } from "lucide-react";
import { useEffect, useState } from "react";
import {
  DESKTOP_DOWNLOAD_OPTIONS,
  detectDesktopPlatform,
  refineDesktopPlatform,
  type DesktopDownloadOption,
  type DesktopPlatformId,
} from "@/lib/helper-config";

export function useDesktopPlatform(): DesktopPlatformId | null {
  const [platform, setPlatform] = useState<DesktopPlatformId | null>(() =>
    detectDesktopPlatform(),
  );

  useEffect(() => {
    let active = true;
    void refineDesktopPlatform().then((refined) => {
      if (active) {
        setPlatform((prev) => (prev === refined ? prev : refined));
      }
    });
    return () => {
      active = false;
    };
  }, []);

  return platform;
}

export function DesktopDownloadNote({ message }: { message: string }) {
  return (
    <p
      role="status"
      aria-live="polite"
      className="dl-reveal flex items-start gap-2 rounded-lg border border-[#dbeafe] bg-[#eff6ff] px-3 py-2.5 text-[13px] text-[#1e3a8a] leading-relaxed text-left"
    >
      <Check
        size={15}
        aria-hidden="true"
        className="shrink-0 mt-0.5 text-[#2563eb]"
      />
      <span>{message}</span>
    </p>
  );
}

export function OtherVersionsToggle({
  open,
  controlsId,
  onToggle,
}: {
  open: boolean;
  controlsId: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={controlsId}
      onClick={onToggle}
      className="inline-flex items-center gap-1 text-[13px] font-medium text-[#334155] hover:text-[#0f172a] transition-colors duration-150 cursor-pointer"
    >
      <span>Other versions</span>
      <ChevronDown
        size={14}
        aria-hidden="true"
        className={`transition-transform duration-150 ${
          open ? "rotate-180" : ""
        }`}
      />
    </button>
  );
}

export function DesktopOtherVersionsList({
  id,
  detectedPlatform,
  onSelectDownload,
  layout = "row",
}: {
  id: string;
  detectedPlatform: DesktopPlatformId | null;
  onSelectDownload: (option: DesktopDownloadOption) => void;
  layout?: "row" | "grid";
}) {
  return (
    <div
      id={id}
      role="region"
      aria-label="Other desktop versions"
      className={`dl-reveal ${
        layout === "grid"
          ? "grid grid-cols-2 gap-1.5"
          : "flex flex-wrap items-center gap-1.5"
      }`}
    >
      {DESKTOP_DOWNLOAD_OPTIONS.map((option) => {
        const isDetected = option.id === detectedPlatform;
        return (
          <a
            key={option.id}
            href={option.url}
            download={option.filename}
            onClick={() => onSelectDownload(option)}
            className={`inline-flex items-center ${
              layout === "grid" ? "justify-center" : ""
            } gap-1.5 min-h-[36px] px-3 rounded-lg border text-[13px] font-medium transition-colors duration-150 no-underline ${
              isDetected
                ? "border-[#bfdbfe] bg-[#eff6ff] text-[#1d4ed8] hover:bg-[#dbeafe]"
                : "border-[#e2e8f0] bg-[#f8fafc] text-[#334155] hover:bg-[#eff6ff] hover:border-[#bfdbfe] hover:text-[#1d4ed8]"
            }`}
          >
            <Download size={13} aria-hidden="true" className="opacity-75 shrink-0" />
            <span>{option.shortLabel}</span>
          </a>
        );
      })}
    </div>
  );
}
