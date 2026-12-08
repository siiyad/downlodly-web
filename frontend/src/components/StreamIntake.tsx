"use client";

import { ClipboardPaste, Link2, Loader2, Upload, X } from "lucide-react";
import { useState, type FormEvent, type KeyboardEvent } from "react";
import { ErrorAlertCard } from "@/components/ErrorAlertCard";
import type { StructuredErrorDetail } from "@/lib/types";

export type IntakeMode = "link" | "local";

interface StreamIntakeProps {
  mode: IntakeMode;
  onChangeMode: (next: IntakeMode) => void;
  url: string;
  onChangeUrl: (next: string) => void;
  onInspect: (targetUrl: string) => void;
  isProbing: boolean;
  isWakingEngine: boolean;
  error: StructuredErrorDetail | null;
  onClearError: () => void;
}

export function StreamIntake({
  mode,
  onChangeMode,
  url,
  onChangeUrl,
  onInspect,
  isProbing,
  isWakingEngine,
  error,
  onClearError,
}: StreamIntakeProps) {
  const [touched, setTouched] = useState(false);

  const trimmed = url.trim();
  const isInvalidSyntax =
    touched && trimmed.length > 0 && !/^https?:\/\/\S+$/i.test(trimmed);

  const syntaxError: StructuredErrorDetail | null = isInvalidSyntax
    ? {
        code: "INVALID_URL_SYNTAX",
        title: "Invalid media URL",
        message: "Enter a complete public http:// or https:// stream or video address.",
      }
    : null;

  const activeError = error ?? syntaxError;

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setTouched(true);
    if (!trimmed || !/^https?:\/\/\S+$/i.test(trimmed)) return;
    onInspect(trimmed);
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
          onInspect(next);
        }
      }
    } catch {
      // Clipboard access unavailable; user can paste via keyboard
    }
  }

  function handleModeKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      onChangeMode(mode === "link" ? "local" : "link");
    }
  }

  return (
    <section
      id="intake"
      aria-labelledby="intake-heading"
      className="w-full space-y-5"
    >
      <div className="text-center space-y-2.5">
        <h1
          id="intake-heading"
          className="text-2xl sm:text-3xl font-semibold tracking-tight text-[#0f172a]"
        >
          Download and convert open media
        </h1>
        <p className="text-sm sm:text-base text-[#64748b] max-w-xl mx-auto">
          {mode === "link"
            ? "Paste a public stream or video link to choose a format and download."
            : "Convert local images, extract audio, or trim MP4 right in your browser."}
        </p>

        <div className="pt-1 flex justify-center">
          <div
            role="tablist"
            aria-label="Media source mode"
            className="inline-grid grid-cols-2 p-1 rounded-xl bg-[#f8fafc] border border-[#e2e8f0]"
          >
            <button
              id="mode-tab-link"
              type="button"
              role="tab"
              aria-selected={mode === "link"}
              onClick={() => onChangeMode("link")}
              onKeyDown={handleModeKeyDown}
              className={`inline-flex items-center justify-center gap-1.5 min-h-[36px] px-4 rounded-lg text-sm font-medium transition-[background-color,color,box-shadow] duration-150 cursor-pointer ${
                mode === "link"
                  ? "bg-white text-[#0f172a] shadow-xs"
                  : "text-[#475569] hover:text-[#0f172a]"
              }`}
            >
              <Link2 size={15} aria-hidden="true" />
              <span>From Link</span>
            </button>

            <button
              id="mode-tab-local"
              type="button"
              role="tab"
              aria-selected={mode === "local"}
              onClick={() => onChangeMode("local")}
              onKeyDown={handleModeKeyDown}
              className={`inline-flex items-center justify-center gap-1.5 min-h-[36px] px-4 rounded-lg text-sm font-medium transition-[background-color,color,box-shadow] duration-150 cursor-pointer ${
                mode === "local"
                  ? "bg-white text-[#0f172a] shadow-xs"
                  : "text-[#475569] hover:text-[#0f172a]"
              }`}
            >
              <Upload size={15} aria-hidden="true" />
              <span>Local File</span>
            </button>
          </div>
        </div>
      </div>

      {mode === "link" ? (
        <>
          <form onSubmit={handleSubmit} noValidate className="space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 p-1.5 rounded-xl bg-white border border-[#e2e8f0] shadow-[0_2px_12px_-2px_rgba(15,23,42,0.06),0_1px_2px_rgba(15,23,42,0.04)] focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-500/20 transition-[border-color,box-shadow] duration-150">
              <div className="flex-1 min-w-0 flex items-center pl-2.5 pr-1">
                <Link2
                  size={17}
                  aria-hidden="true"
                  className="text-[#64748b] shrink-0 mr-2.5"
                />
                <label htmlFor="stream-url-input" className="sr-only">
                  Media stream or video URL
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
                  className="w-full min-w-0 min-h-[40px] bg-transparent border-0 text-sm text-[#0f172a] placeholder:text-[#94a3b8] outline-none focus:outline-none focus-visible:outline-none focus:ring-0 focus-visible:ring-0"
                  placeholder="Paste a public video, audio, image, or .m3u8 URL..."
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
                    className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-[#64748b] hover:text-[#0f172a] hover:bg-[#f8fafc] transition-colors duration-150 shrink-0 cursor-pointer"
                  >
                    <X size={15} aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handlePaste}
                    aria-label="Paste URL from clipboard"
                    title="Paste from clipboard"
                    className="inline-flex items-center justify-center w-9 h-9 rounded-lg text-[#475569] hover:text-[#0f172a] hover:bg-[#f8fafc] transition-colors duration-150 shrink-0 cursor-pointer"
                  >
                    <ClipboardPaste size={16} aria-hidden="true" />
                  </button>
                )}
              </div>

              <button
                type="submit"
                disabled={isProbing}
                className="inline-flex items-center justify-center gap-2 min-h-[42px] px-5 rounded-lg bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-60 text-white text-sm font-semibold transition-colors duration-150 shrink-0 cursor-pointer disabled:cursor-not-allowed active:translate-y-px"
              >
                {isProbing ? (
                  <>
                    <Loader2 size={15} aria-hidden="true" className="animate-spin" />
                    <span>{isWakingEngine ? "Waking media engine..." : "Fetching..."}</span>
                  </>
                ) : (
                  <span>Fetch</span>
                )}
              </button>
            </div>

            <p className="text-center text-xs text-[#64748b]">
              Supports open HLS (.m3u8), MP4/WebM videos, MP3/audio streams, images, and public non-DRM media.
            </p>
          </form>

          {activeError ? (
            <ErrorAlertCard
              error={activeError}
              onDismiss={() => {
                onClearError();
                setTouched(false);
              }}
            />
          ) : null}
        </>
      ) : null}
    </section>
  );
}
