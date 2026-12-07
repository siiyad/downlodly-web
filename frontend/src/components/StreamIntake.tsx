"use client";

import { ClipboardPaste, Search, X } from "lucide-react";
import { useState, type FormEvent } from "react";

const SAMPLE_STREAMS: ReadonlyArray<{ label: string; url: string }> = [
  {
    label: "Sintel Open Trailer (MP4)",
    url: "https://media.w3.org/2010/05/sintel/trailer.mp4",
  },
  {
    label: "Mux Public Stream (HLS m3u8)",
    url: "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8",
  },
  {
    label: "Apple fMP4 Sample (HLS m3u8)",
    url: "https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8",
  },
];

interface StreamIntakeProps {
  url: string;
  onChangeUrl: (next: string) => void;
  onProbe: (targetUrl: string) => void;
  isProbing: boolean;
  errorMessage: string | null;
}

export function StreamIntake({
  url,
  onChangeUrl,
  onProbe,
  isProbing,
  errorMessage,
}: StreamIntakeProps) {
  const [touched, setTouched] = useState(false);

  const trimmed = url.trim();
  const isInvalidSyntax =
    touched && trimmed.length > 0 && !/^https?:\/\/\S+$/i.test(trimmed);
  const activeError = errorMessage || (isInvalidSyntax ? "Enter a valid http:// or https:// media URL." : null);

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
        setTouched(true);
        if (/^https?:\/\/\S+$/i.test(next)) {
          onProbe(next);
        }
      }
    } catch {
      // Clipboard permission denied; user can paste manually with Ctrl+V
    }
  }

  return (
    <section id="intake" className="rim-well" aria-labelledby="intake-heading">
      <div className="flex flex-col gap-2 mb-5">
        <h1 id="intake-heading" className="text-2xl sm:text-3xl font-medium">
          Inspect and extract open media streams
        </h1>
        <p className="lead" style={{ color: "var(--color-ink-2)" }}>
          Paste a public video, playlist, or HLS m3u8 stream to convert formats, embed metadata tags, and organize folders without touching a terminal.
        </p>
      </div>

      <form onSubmit={handleSubmit} noValidate>
        <label htmlFor="stream-url-input" className="rim-label">
          Stream or playlist URL
        </label>

        <div className="flex flex-col sm:flex-row gap-2">
          <div className="relative flex-1 min-w-0">
            <input
              id="stream-url-input"
              name="streamUrl"
              type="url"
              inputMode="url"
              autoComplete="url"
              required
              aria-required="true"
              aria-invalid={Boolean(activeError)}
              aria-describedby="stream-url-helper"
              className="rim-input rim-measure pr-16"
              placeholder="https://example.com/stream.m3u8"
              value={url}
              onChange={(e) => onChangeUrl(e.target.value)}
              onBlur={() => setTouched(true)}
            />
            <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-1">
              {url ? (
                <button
                  type="button"
                  onClick={() => {
                    onChangeUrl("");
                    setTouched(false);
                  }}
                  aria-label="Clear URL"
                  className="p-1.5"
                  style={{ color: "var(--color-muted)" }}
                >
                  <X size={15} aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handlePaste}
                  aria-label="Paste URL from clipboard"
                  className="p-1.5"
                  style={{ color: "var(--color-muted)" }}
                >
                  <ClipboardPaste size={15} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          <button
            type="submit"
            disabled={isProbing}
            className="rim-btn rim-btn-primary sm:min-w-[164px]"
          >
            <Search size={16} aria-hidden="true" />
            <span>{isProbing ? "Inspecting..." : "Inspect stream"}</span>
          </button>
        </div>

        <p
          id="stream-url-helper"
          role={activeError ? "alert" : undefined}
          className="mt-1.5 text-sm min-h-[1.5rem]"
          style={{ color: activeError ? "var(--color-error)" : "var(--color-muted)" }}
        >
          {activeError ?? "Supports open HLS (.m3u8), MP4, WebM, and public non-DRM streams."}
        </p>
      </form>

      <div className="rim-rule-top mt-4 flex flex-wrap items-center gap-2">
        <span className="text-sm mr-1" style={{ color: "var(--color-muted)" }}>
          Test presets
        </span>
        {SAMPLE_STREAMS.map((sample) => (
          <button
            key={sample.url}
            type="button"
            disabled={isProbing}
            onClick={() => {
              onChangeUrl(sample.url);
              setTouched(true);
              onProbe(sample.url);
            }}
            className="rim-btn rim-btn-sm"
          >
            {sample.label}
          </button>
        ))}
      </div>
    </section>
  );
}
