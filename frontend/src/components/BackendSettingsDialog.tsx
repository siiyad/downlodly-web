"use client";

import { CheckCircle2, RefreshCw, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { fetchHealth, getDefaultApiBaseUrl } from "@/lib/api";
import type { HealthResponse } from "@/lib/types";

interface BackendSettingsDialogProps {
  isOpen: boolean;
  currentUrl: string;
  onClose: () => void;
  onSaveUrl: (nextUrl: string) => void;
}

export function BackendSettingsDialog({
  isOpen,
  currentUrl,
  onClose,
  onSaveUrl,
}: BackendSettingsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [draftUrl, setDraftUrl] = useState(currentUrl);
  const [probeStatus, setProbeStatus] = useState<{
    checking: boolean;
    health: HealthResponse | null;
    error: string | null;
  }>({ checking: false, health: null, error: null });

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
      const health = await fetchHealth(cleaned);
      setProbeStatus({ checking: false, health, error: null });
    } catch (err) {
      setProbeStatus({
        checking: false,
        health: null,
        error: err instanceof Error ? err.message : "Could not reach backend /health endpoint.",
      });
    }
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
    onSaveUrl(cleaned);
    onClose();
  }

  return (
    <dialog
      ref={dialogRef}
      className="rim-dialog"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      aria-labelledby="worker-dialog-title"
    >
      <div className="flex items-start justify-between gap-4 mb-4">
        <div>
          <h2 id="worker-dialog-title" className="text-lg font-medium">
            Media worker connection
          </h2>
          <p className="text-sm mt-1" style={{ color: "var(--color-muted)" }}>
            Switch between the hosted cloud FastAPI worker and a local Docker instance if a public IP hits stream rate limits.
          </p>
        </div>
        <button
          type="button"
          className="rim-btn rim-btn-sm"
          onClick={onClose}
          aria-label="Close worker settings"
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>

      <form onSubmit={handleSave} className="space-y-4">
        <div>
          <label htmlFor="worker-url-input" className="rim-label">
            Backend API base URL
          </label>
          <input
            id="worker-url-input"
            type="url"
            className="rim-input rim-measure"
            value={draftUrl}
            onChange={(e) => setDraftUrl(e.target.value)}
            placeholder="http://localhost:8000"
            required
          />
        </div>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="rim-btn rim-btn-sm"
            onClick={() => setDraftUrl(getDefaultApiBaseUrl())}
          >
            Default ({getDefaultApiBaseUrl()})
          </button>
          <button
            type="button"
            className="rim-btn rim-btn-sm"
            onClick={() => setDraftUrl("http://localhost:8000")}
          >
            Use localhost:8000
          </button>
        </div>

        {probeStatus.health ? (
          <div
            className="rim-well-sunken text-sm flex items-center gap-2"
            style={{ borderColor: "var(--color-success)" }}
          >
            <CheckCircle2 size={16} style={{ color: "var(--color-success)" }} aria-hidden="true" />
            <span className="rim-measure">
              Connected: yt-dlp {probeStatus.health.yt_dlp_version}, FFmpeg{" "}
              {probeStatus.health.ffmpeg_version}
            </span>
          </div>
        ) : null}

        {probeStatus.error ? (
          <p role="alert" className="text-sm" style={{ color: "var(--color-error)" }}>
            {probeStatus.error}
          </p>
        ) : null}

        <div className="rim-rule-top flex flex-wrap justify-between gap-2">
          <button
            type="button"
            className="rim-btn"
            disabled={probeStatus.checking}
            onClick={() => testConnection(draftUrl)}
          >
            <RefreshCw size={15} aria-hidden="true" />
            <span>{probeStatus.checking ? "Checking..." : "Test /api/health"}</span>
          </button>

          <div className="flex gap-2">
            <button type="button" className="rim-btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="rim-btn rim-btn-primary">
              Save worker URL
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
