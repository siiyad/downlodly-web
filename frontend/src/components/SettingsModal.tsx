"use client";

import {
  CheckCircle2,
  Cloud,
  Cookie,
  HardDrive,
  Laptop,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { fetchHealth, getDefaultApiBaseUrl } from "@/lib/api";
import { formatBytes } from "@/lib/formatters";
import type { HealthResponse } from "@/lib/types";

interface SettingsModalProps {
  isOpen: boolean;
  currentUrl: string;
  health: HealthResponse | null;
  sessionCookies: string;
  onClose: () => void;
  onSaveUrl: (nextUrl: string) => void;
  onUpdateCookies: (nextCookies: string) => void;
}

export function SettingsModal({
  isOpen,
  currentUrl,
  health,
  sessionCookies,
  onClose,
  onSaveUrl,
  onUpdateCookies,
}: SettingsModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [draftUrl, setDraftUrl] = useState(currentUrl);
  const [draftCookies, setDraftCookies] = useState(sessionCookies);
  const [probeStatus, setProbeStatus] = useState<{
    checking: boolean;
    health: HealthResponse | null;
    error: string | null;
  }>({ checking: false, health: health, error: null });

  const cloudUrl = getDefaultApiBaseUrl();
  const localUrl = "http://localhost:8000";

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) {
      dialog.showModal();
    } else if (!isOpen && dialog.open) {
      dialog.close();
    }
  }, [isOpen]);

  async function testConnection(target: string) {
    const cleaned = target.trim().replace(/\/+$/, "");
    if (!/^https?:\/\/\S+$/i.test(cleaned)) {
      setProbeStatus({
        checking: false,
        health: null,
        error: "Enter a valid http:// or https:// worker URL.",
      });
      return;
    }
    setProbeStatus({ checking: true, health: null, error: null });
    try {
      const nextHealth = await fetchHealth(cleaned);
      setProbeStatus({ checking: false, health: nextHealth, error: null });
    } catch (err) {
      setProbeStatus({
        checking: false,
        health: null,
        error: err instanceof Error ? err.message : "Could not reach worker /api/health.",
      });
    }
  }

  function handleFileUpload(e: ChangeEvent<HTMLInputElement>) {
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

  function handleSave(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const cleaned = draftUrl.trim().replace(/\/+$/, "");
    if (!/^https?:\/\/\S+$/i.test(cleaned)) {
      setProbeStatus({
        checking: false,
        health: null,
        error: "Enter a valid http:// or https:// worker URL.",
      });
      return;
    }
    onUpdateCookies(draftCookies);
    onSaveUrl(cleaned);
    onClose();
  }

  return (
    <dialog
      ref={dialogRef}
      className="studio-dialog"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      aria-labelledby="studio-settings-title"
    >
      <div className="flex items-start justify-between gap-4 mb-5">
        <div>
          <h2 id="studio-settings-title" className="text-lg font-bold">
            Studio & Engine Settings
          </h2>
          <p className="text-sm mt-1" style={{ color: "var(--color-muted)" }}>
            Configure your media processing worker endpoint, view engine diagnostics, or attach temporary session cookies.
          </p>
        </div>
        <button
          type="button"
          className="studio-icon-btn shrink-0"
          onClick={onClose}
          aria-label="Close studio settings"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      <form onSubmit={handleSave} className="space-y-6">
        <div className="space-y-3">
          <span className="studio-label">Worker endpoint</span>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <button
              type="button"
              className="studio-option-tile"
              aria-pressed={draftUrl === cloudUrl}
              onClick={() => setDraftUrl(cloudUrl)}
            >
              <div className="space-y-0.5 min-w-0">
                <div className="flex items-center gap-2">
                  <Cloud size={15} aria-hidden="true" style={{ color: "var(--color-accent)" }} />
                  <span className="font-semibold text-sm">Cloud Engine</span>
                </div>
                <p className="studio-mono text-xs truncate" style={{ color: "var(--color-muted)" }}>
                  {cloudUrl}
                </p>
              </div>
            </button>

            <button
              type="button"
              className="studio-option-tile"
              aria-pressed={draftUrl === localUrl}
              onClick={() => setDraftUrl(localUrl)}
            >
              <div className="space-y-0.5 min-w-0">
                <div className="flex items-center gap-2 whitespace-nowrap">
                  <Laptop size={15} aria-hidden="true" style={{ color: "var(--color-success)" }} />
                  <span className="font-semibold text-sm">Local Worker</span>
                </div>
                <p className="studio-mono text-xs truncate" style={{ color: "var(--color-muted)" }}>
                  {localUrl}
                </p>
              </div>
            </button>
          </div>

          <div>
            <label htmlFor="worker-url-input" className="studio-label">
              Custom API base URL
            </label>
            <div className="flex gap-2">
              <input
                id="worker-url-input"
                type="url"
                className="studio-input studio-mono"
                value={draftUrl}
                onChange={(e) => setDraftUrl(e.target.value)}
                placeholder="http://localhost:8000"
                required
              />
              <button
                type="button"
                className="studio-btn shrink-0"
                disabled={probeStatus.checking}
                onClick={() => testConnection(draftUrl)}
              >
                <RefreshCw size={15} aria-hidden="true" />
                <span>{probeStatus.checking ? "Checking..." : "Test"}</span>
              </button>
            </div>
          </div>
        </div>

        {probeStatus.health ? (
          <div
            className="studio-well space-y-2"
            style={{ borderColor: "var(--color-success-border)" }}
          >
            <div className="flex items-center gap-2 text-xs font-semibold" style={{ color: "var(--color-success)" }}>
              <CheckCircle2 size={15} aria-hidden="true" />
              <span>Engine connected & healthy</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs studio-mono" style={{ color: "var(--color-ink-2)" }}>
              <div>yt-dlp: {probeStatus.health.yt_dlp_version}</div>
              <div>FFmpeg: {probeStatus.health.ffmpeg_version}</div>
              <div className="flex items-center gap-1">
                <HardDrive size={12} aria-hidden="true" />
                <span>{formatBytes(probeStatus.health.disk_free_bytes)} free</span>
              </div>
            </div>
          </div>
        ) : null}

        {probeStatus.error ? (
          <p role="alert" className="text-sm" style={{ color: "var(--color-error)" }}>
            {probeStatus.error}
          </p>
        ) : null}

        <div
          className="pt-4 space-y-3"
          style={{ borderTop: "1px solid var(--color-rule)" }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Cookie size={16} aria-hidden="true" style={{ color: "var(--color-accent)" }} />
              <span className="text-sm font-semibold">
                Temporary session cookies.txt (optional)
              </span>
            </div>

            <div className="flex items-center gap-2">
              <label className="studio-btn studio-btn-sm cursor-pointer">
                <Upload size={13} aria-hidden="true" />
                <span>Load .txt</span>
                <input
                  type="file"
                  accept=".txt,text/plain"
                  onChange={handleFileUpload}
                  className="visually-hidden"
                />
              </label>
              {draftCookies ? (
                <button
                  type="button"
                  className="studio-btn studio-btn-ghost studio-btn-sm"
                  onClick={() => setDraftCookies("")}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  <span>Clear</span>
                </button>
              ) : null}
            </div>
          </div>

          <textarea
            className="studio-textarea studio-mono text-xs"
            placeholder="# Netscape HTTP Cookie File&#10;Paste Netscape cookies.txt here only if a host challenges cloud IPs."
            value={draftCookies}
            onChange={(e) => setDraftCookies(e.target.value)}
            aria-label="Session Netscape cookies.txt"
          />

          <p className="flex items-start gap-2 text-xs" style={{ color: "var(--color-muted)" }}>
            <ShieldCheck size={14} className="shrink-0 mt-0.5" style={{ color: "var(--color-success)" }} aria-hidden="true" />
            <span>
              Held only in browser memory for this session. Sent per-request to a single-use 0600 temp file and deleted immediately after the job completes. Never logged or persisted.
            </span>
          </p>
        </div>

        <div
          className="pt-4 flex flex-wrap justify-end gap-2"
          style={{ borderTop: "1px solid var(--color-rule)" }}
        >
          <button type="button" className="studio-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="studio-btn studio-btn-primary">
            Save Settings
          </button>
        </div>
      </form>
    </dialog>
  );
}
