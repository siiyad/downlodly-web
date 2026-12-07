"use client";

import { AlertTriangle, Cookie, Play, Server, Upload, X } from "lucide-react";
import { useState, type ChangeEvent } from "react";
import type { StructuredErrorDetail } from "@/lib/types";

interface ErrorAlertCardProps {
  error: StructuredErrorDetail;
  hasSessionCookies: boolean;
  onAttachCookiesAndRetry: (cookiesText: string) => void;
  onOpenSettings: () => void;
  onTrySample: () => void;
  onDismiss: () => void;
}

export function ErrorAlertCard({
  error,
  hasSessionCookies,
  onAttachCookiesAndRetry,
  onOpenSettings,
  onTrySample,
  onDismiss,
}: ErrorAlertCardProps) {
  const [cookieDrawerOpen, setCookieDrawerOpen] = useState(false);
  const [draftCookies, setDraftCookies] = useState("");

  function handleCookieFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setDraftCookies(reader.result);
      }
    };
    reader.readAsText(file);
  }

  return (
    <div role="alert" className="studio-error-card space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <span
            className="mt-0.5 shrink-0 p-1.5 rounded-lg"
            style={{
              background: "var(--color-paper-2)",
              color: "var(--color-error)",
            }}
            aria-hidden="true"
          >
            <AlertTriangle size={18} />
          </span>
          <div className="space-y-1 min-w-0">
            <h2
              className="text-sm sm:text-base font-semibold"
              style={{ color: "var(--color-ink)" }}
            >
              {error.title}
            </h2>
            <p className="text-sm" style={{ color: "var(--color-ink-2)" }}>
              {error.message}
            </p>
            {error.hint ? (
              <p className="text-xs sm:text-sm" style={{ color: "var(--color-muted)" }}>
                {error.hint}
              </p>
            ) : null}
          </div>
        </div>

        <button
          type="button"
          className="studio-icon-btn shrink-0"
          onClick={onDismiss}
          aria-label="Dismiss alert"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        {error.can_retry_with_cookies ? (
          <button
            type="button"
            className="studio-btn studio-btn-sm"
            onClick={() => setCookieDrawerOpen((prev) => !prev)}
          >
            <Cookie size={14} aria-hidden="true" />
            <span>
              {hasSessionCookies
                ? "Update session cookies.txt"
                : "Attach session cookies.txt"}
            </span>
          </button>
        ) : null}

        {error.can_retry_locally ? (
          <button
            type="button"
            className="studio-btn studio-btn-sm"
            onClick={onOpenSettings}
          >
            <Server size={14} aria-hidden="true" />
            <span>Switch to Local Worker</span>
          </button>
        ) : null}

        <button
          type="button"
          className="studio-btn studio-btn-sm"
          onClick={onTrySample}
        >
          <Play size={14} aria-hidden="true" />
          <span>Try Sample Stream</span>
        </button>

        <button
          type="button"
          className="studio-btn studio-btn-ghost studio-btn-sm"
          onClick={onDismiss}
        >
          Dismiss
        </button>
      </div>

      {cookieDrawerOpen ? (
        <div className="studio-well space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium" style={{ color: "var(--color-ink)" }}>
              Temporary Netscape cookies.txt (in-memory only, deleted immediately after request)
            </span>
            <label className="studio-btn studio-btn-sm cursor-pointer">
              <Upload size={13} aria-hidden="true" />
              <span>Upload .txt</span>
              <input
                type="file"
                accept=".txt,text/plain"
                onChange={handleCookieFileChange}
                className="visually-hidden"
              />
            </label>
          </div>
          <textarea
            className="studio-textarea studio-mono text-xs"
            placeholder="# Netscape HTTP Cookie File&#10;.youtube.com&#9;TRUE&#9;/&#9;TRUE&#9;..."
            value={draftCookies}
            onChange={(e) => setDraftCookies(e.target.value)}
            aria-label="Paste Netscape cookies.txt contents"
          />
          <div className="flex flex-wrap justify-end gap-2">
            <button
              type="button"
              className="studio-btn studio-btn-sm"
              onClick={() => setCookieDrawerOpen(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="studio-btn studio-btn-primary studio-btn-sm"
              disabled={!draftCookies.trim()}
              onClick={() => {
                onAttachCookiesAndRetry(draftCookies);
                setCookieDrawerOpen(false);
              }}
            >
              Apply cookies and retry
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
