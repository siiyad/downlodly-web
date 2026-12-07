"use client";

import { ClipboardPaste, Cookie, Link2, Search, X } from "lucide-react";
import { useState, type FormEvent } from "react";
import { ErrorAlertCard } from "@/components/ErrorAlertCard";
import type { StructuredErrorDetail } from "@/lib/types";

export const SAMPLE_STREAMS: ReadonlyArray<{ label: string; url: string }> = [
  {
    label: "Sintel Trailer (MP4)",
    url: "https://media.w3.org/2010/05/sintel/trailer.mp4",
  },
  {
    label: "Mux Stream (HLS)",
    url: "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8",
  },
  {
    label: "Apple BipBop (HLS)",
    url: "https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8",
  },
];

const RECOGNIZED_FORMATS = [
  "HLS .m3u8",
  "MP4 / WebM",
  "Audio Extract",
  "Playlists",
] as const;

interface StreamIntakeProps {
  url: string;
  onChangeUrl: (next: string) => void;
  onProbe: (targetUrl: string, overrideCookies?: string) => void;
  isProbing: boolean;
  error: StructuredErrorDetail | null;
  onClearError: () => void;
  hasSessionCookies: boolean;
  onSaveCookiesAndRetry: (cookiesText: string, targetUrl: string) => void;
  onOpenSettings: () => void;
}

export function StreamIntake({
  url,
  onChangeUrl,
  onProbe,
  isProbing,
  error,
  onClearError,
  hasSessionCookies,
  onSaveCookiesAndRetry,
  onOpenSettings,
}: StreamIntakeProps) {
  const [touched, setTouched] = useState(false);

  const trimmed = url.trim();
  const isInvalidSyntax =
    touched && trimmed.length > 0 && !/^https?:\/\/\S+$/i.test(trimmed);

  const syntaxError: StructuredErrorDetail | null = isInvalidSyntax
    ? {
        code: "INVALID_URL_SYNTAX",
        title: "Invalid media URL format",
        message: "Enter a complete public http:// or https:// media or playlist address.",
        hint: "You can also pick one of the sample streams below to test immediately.",
      }
    : null;

  const activeError = error ?? syntaxError;

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setTouched(true);
    if (!trimmed || !/^https?:\/\/\S+$/i.test(trimmed)) return;
    onProbe(trimmed);
  }

  async function handlePaste() {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        const next = text.trim();
        onChangeUrl(next);
        onClearError();
        setTouched(true);
        if (/^https?:\/\/\S+$/i.test(next)) {
          onProbe(next);
        }
      }
    } catch {
      // Clipboard permission denied; user can paste manually with Ctrl+V
    }
  }

  function handleTrySample(sampleUrl: string) {
    onChangeUrl(sampleUrl);
    onClearError();
    setTouched(true);
    onProbe(sampleUrl);
  }

  return (
    <section
      id="intake"
      className="studio-panel p-6 sm:p-8"
      aria-labelledby="intake-heading"
    >
      <div className="max-w-3xl mx-auto text-center space-y-5">
        <div className="flex flex-wrap items-center justify-center gap-2">
          {RECOGNIZED_FORMATS.map((label) => (
            <span key={label} className="studio-chip">
              {label}
            </span>
          ))}
          {hasSessionCookies ? (
            <button
              type="button"
              onClick={onOpenSettings}
              className="studio-chip"
              style={{
                color: "var(--color-success)",
                borderColor: "var(--color-success-border)",
                background: "var(--color-success-soft)",
              }}
            >
              <Cookie size={12} aria-hidden="true" />
              <span>Session cookies active</span>
            </button>
          ) : null}
        </div>

        <div className="space-y-2">
          <h1
            id="intake-heading"
            className="text-2xl sm:text-4xl font-bold"
            style={{ color: "var(--color-ink)" }}
          >
            Inspect, convert, and organize open media
          </h1>
          <p
            className="text-sm sm:text-base max-w-2xl mx-auto"
            style={{ color: "var(--color-muted)" }}
          >
            Paste any open stream or playlist URL to preview tracks, clip segments, tag metadata, and export cleanly.
          </p>
        </div>

        <form onSubmit={handleSubmit} noValidate className="space-y-3">
          <div className="studio-intake-bar">
            <div className="flex-1 min-w-0 flex items-center">
              <Link2
                size={18}
                aria-hidden="true"
                className="ml-2.5 shrink-0"
                style={{ color: "var(--color-muted)" }}
              />
              <label htmlFor="stream-url-input" className="visually-hidden">
                Media stream or playlist URL
              </label>
              <input
                id="stream-url-input"
                name="streamUrl"
                type="url"
                inputMode="url"
                autoComplete="url"
                required
                aria-required="true"
                aria-invalid={Boolean(activeError)}
                className="studio-intake-input"
                placeholder="Paste HLS (.m3u8), MP4, WebM, or public media URL..."
                value={url}
                onChange={(e) => {
                  onChangeUrl(e.target.value);
                  if (error) onClearError();
                }}
                onBlur={() => setTouched(true)}
              />
              {url ? (
                <button
                  type="button"
                  onClick={() => {
                    onChangeUrl("");
                    onClearError();
                    setTouched(false);
                  }}
                  aria-label="Clear URL"
                  className="studio-btn studio-btn-ghost studio-btn-sm shrink-0 mr-1"
                >
                  <X size={15} aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handlePaste}
                  aria-label="Paste URL from clipboard"
                  className="studio-btn studio-btn-sm shrink-0 mr-1"
                >
                  <ClipboardPaste size={14} aria-hidden="true" />
                  <span className="hidden sm:inline">Paste</span>
                </button>
              )}
            </div>

            <button
              type="submit"
              disabled={isProbing}
              className="studio-btn studio-btn-primary sm:min-w-[158px]"
            >
              <Search size={16} aria-hidden="true" />
              <span>{isProbing ? "Inspecting..." : "Inspect Media"}</span>
            </button>
          </div>
        </form>

        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          <span className="studio-mono text-xs" style={{ color: "var(--color-muted)" }}>
            Try a sample:
          </span>
          {SAMPLE_STREAMS.map((sample) => (
            <button
              key={sample.url}
              type="button"
              disabled={isProbing}
              onClick={() => handleTrySample(sample.url)}
              className="studio-sample-pill"
            >
              {sample.label}
            </button>
          ))}
        </div>

        {activeError ? (
          <div className="text-left pt-2">
            <ErrorAlertCard
              error={activeError}
              hasSessionCookies={hasSessionCookies}
              onAttachCookiesAndRetry={(cookiesText) => {
                if (trimmed) {
                  onSaveCookiesAndRetry(cookiesText, trimmed);
                }
              }}
              onOpenSettings={onOpenSettings}
              onTrySample={() => handleTrySample(SAMPLE_STREAMS[1].url)}
              onDismiss={() => {
                onClearError();
                setTouched(false);
              }}
            />
          </div>
        ) : null}
      </div>
    </section>
  );
}
