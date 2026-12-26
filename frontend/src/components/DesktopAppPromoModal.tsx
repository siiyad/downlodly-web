"use client";

import { ArrowUpRight, Download, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  DESKTOP_DEEP_LINK_URL,
  DESKTOP_RELEASES_URL,
  getDesktopDownloadLabel,
} from "@/lib/helper-config";

interface DesktopAppPromoModalProps {
  isOpen: boolean;
  onDismiss: () => void;
}

export function DesktopAppPromoModal({
  isOpen,
  onDismiss,
}: DesktopAppPromoModalProps) {
  const [downloadLabel] = useState<string>(() => getDesktopDownloadLabel());
  const dialogRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLAnchorElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;

    restoreFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const focusTimer = window.setTimeout(() => {
      primaryRef.current?.focus();
    }, 0);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onDismiss();
        return;
      }
      if (e.key === "Tab" && dialogRef.current) {
        const focusable = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener("keydown", handleKeyDown);
      restoreFocusRef.current?.focus();
      restoreFocusRef.current = null;
    };
  }, [isOpen, onDismiss]);

  if (!isOpen) {
    return null;
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#0f172a]/35 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onDismiss();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="desktop-promo-title"
        aria-describedby="desktop-promo-desc"
        className="dl-reveal relative w-full max-w-md rounded-2xl border border-[#e2e8f0] bg-white p-6 shadow-[0_20px_50px_-16px_rgba(15,23,42,0.22)] space-y-5"
      >
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Close download prompt"
          className="absolute top-4 right-4 inline-flex items-center justify-center w-8 h-8 rounded-lg text-[#64748b] hover:text-[#0f172a] hover:bg-[#f8fafc] transition-colors duration-150 cursor-pointer"
        >
          <X size={16} aria-hidden="true" />
        </button>

        <div className="space-y-3 pr-6">
          <span
            className="inline-flex items-center justify-center w-10 h-10 rounded-xl bg-[#0f172a] shrink-0"
            aria-hidden="true"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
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

          <h2
            id="desktop-promo-title"
            className="text-lg font-semibold tracking-tight text-[#0f172a] leading-snug"
          >
            Get the free Downlodly app for unlimited downloads
          </h2>

          <p
            id="desktop-promo-desc"
            className="text-sm text-[#475569] leading-relaxed"
          >
            Install once on your computer to download videos directly through
            your own connection — free, private, open-source, and no server
            limits.
          </p>
        </div>

        <div className="space-y-2.5">
          <a
            ref={primaryRef}
            href={DESKTOP_RELEASES_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="w-full inline-flex items-center justify-center gap-2 min-h-[42px] px-4 rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-sm font-semibold transition-colors duration-150 no-underline"
          >
            <Download size={16} aria-hidden="true" />
            <span>{downloadLabel}</span>
          </a>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <a
              href={DESKTOP_DEEP_LINK_URL}
              className="inline-flex items-center gap-1 text-xs font-medium text-[#2563eb] hover:text-[#1d4ed8] hover:underline"
            >
              <span>Already installed? Open app</span>
              <ArrowUpRight size={13} aria-hidden="true" />
            </a>

            <button
              type="button"
              onClick={onDismiss}
              className="text-xs font-medium text-[#475569] hover:text-[#0f172a] transition-colors duration-150 cursor-pointer"
            >
              Continue in browser
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
