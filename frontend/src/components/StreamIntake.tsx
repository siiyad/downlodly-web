"use client";

import {
  ChevronDown,
  ClipboardPaste,
  Cookie,
  FileUp,
  Link2,
  Loader2,
  Upload,
  X,
} from "lucide-react";
import {
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { ErrorAlertCard } from "@/components/ErrorAlertCard";
import { PlatformLogoStrip } from "@/components/PlatformLogos";
import { MAX_COOKIES_TXT_BYTES, isHelperMode } from "@/lib/helper-config";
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
  cookiesTxt?: string;
  onChangeCookiesTxt?: (next: string) => void;
}

function isLoginRequiredError(error: StructuredErrorDetail | null): boolean {
  if (!error) return false;
  if (error.code === "CLOUD_HOST_RESTRICTED") return true;
  if (error.code === "UNSUPPORTED_OR_PRIVATE") {
    const haystack = `${error.title} ${error.message}`.toLowerCase();
    return (
      haystack.includes("sign-in") ||
      haystack.includes("sign in") ||
      haystack.includes("login") ||
      haystack.includes("authentication") ||
      haystack.includes("private") ||
      haystack.includes("age-restricted") ||
      haystack.includes("members-only")
    );
  }
  return false;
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
  cookiesTxt = "",
  onChangeCookiesTxt,
}: StreamIntakeProps) {
  const helperMode = isHelperMode();
  const [touched, setTouched] = useState(false);
  const [cookiesOpen, setCookiesOpen] = useState(false);
  const [cookiesError, setCookiesError] = useState<string | null>(null);
  const cookieFileRef = useRef<HTMLInputElement>(null);

  const trimmed = url.trim();
  const hasCookies = Boolean(helperMode && cookiesTxt.trim());
  const cookiesByteCount = hasCookies ? new TextEncoder().encode(cookiesTxt).byteLength : 0;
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
  const showCookiesControl = Boolean(
    helperMode && (hasCookies || isLoginRequiredError(error)),
  );

  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setTouched(true);
    if (!trimmed || !/^https?:\/\/\S+$/i.test(trimmed)) return;
    onInspect(trimmed);
  }

  function handleClearCookies() {
    onChangeCookiesTxt?.("");
    setCookiesError(null);
    if (cookieFileRef.current) {
      cookieFileRef.current.value = "";
    }
  }

  function handleCookiesTextChange(next: string) {
    const bytes = new TextEncoder().encode(next).byteLength;
    if (bytes > MAX_COOKIES_TXT_BYTES) {
      setCookiesError("cookies.txt exceeds the 512 KB limit.");
      return;
    }
    setCookiesError(null);
    onChangeCookiesTxt?.(next);
  }

  async function handleCookiesFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > MAX_COOKIES_TXT_BYTES) {
      setCookiesError("Selected file exceeds the 512 KB limit.");
      e.target.value = "";
      return;
    }
    try {
      const content = await file.text();
      handleCookiesTextChange(content);
    } catch {
      setCookiesError("Could not read the selected cookies.txt file.");
    }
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
      <div className="text-center space-y-4">
        <h1
          id="intake-heading"
          className="text-[28px] sm:text-[34px] leading-tight font-semibold tracking-tight text-[#0f172a]"
        >
          Fast media downloader
        </h1>

        <div className="flex justify-center">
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
              className={`inline-flex items-center justify-center gap-1.5 min-h-[38px] px-4 rounded-lg text-[15px] font-medium transition-[background-color,color,box-shadow] duration-150 cursor-pointer ${
                mode === "link"
                  ? "bg-white text-[#0f172a] shadow-xs"
                  : "text-[#475569] hover:text-[#0f172a]"
              }`}
            >
              <Link2 size={16} aria-hidden="true" />
              <span>From Link</span>
            </button>

            <button
              id="mode-tab-local"
              type="button"
              role="tab"
              aria-selected={mode === "local"}
              onClick={() => onChangeMode("local")}
              onKeyDown={handleModeKeyDown}
              className={`inline-flex items-center justify-center gap-1.5 min-h-[38px] px-4 rounded-lg text-[15px] font-medium transition-[background-color,color,box-shadow] duration-150 cursor-pointer ${
                mode === "local"
                  ? "bg-white text-[#0f172a] shadow-xs"
                  : "text-[#475569] hover:text-[#0f172a]"
              }`}
            >
              <Upload size={16} aria-hidden="true" />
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
                  className="w-full min-w-0 min-h-[42px] bg-transparent border-0 text-[15px] text-[#0f172a] placeholder:text-[#64748b] outline-none focus:outline-none focus-visible:outline-none focus:ring-0 focus-visible:ring-0"
                  placeholder="Paste a YouTube, Spotify, Instagram, image, or .m3u8 URL..."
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
                className="inline-flex items-center justify-center gap-2 min-h-[44px] px-6 rounded-lg bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-60 text-white text-[15px] font-semibold transition-colors duration-150 shrink-0 cursor-pointer disabled:cursor-not-allowed active:translate-y-px"
              >
                {isProbing ? (
                  <>
                    <Loader2 size={16} aria-hidden="true" className="animate-spin" />
                    <span>{isWakingEngine ? "Waking media engine..." : "Fetching..."}</span>
                  </>
                ) : (
                  <span>Fetch</span>
                )}
              </button>
            </div>

            <PlatformLogoStrip />
          </form>

          {activeError ? (
            <ErrorAlertCard
              error={activeError}
              onDismiss={() => {
                onClearError();
                setTouched(false);
                if (!hasCookies) {
                  setCookiesOpen(false);
                }
              }}
            />
          ) : null}

          {showCookiesControl ? (
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  aria-expanded={cookiesOpen}
                  onClick={() => setCookiesOpen((prev) => !prev)}
                  className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[#334155] hover:text-[#0f172a] transition-colors duration-150 cursor-pointer"
                >
                  <Cookie size={14} aria-hidden="true" className="text-[#475569]" />
                  <span>
                    {hasCookies ? "Sign-in cookies loaded" : "Try with cookies.txt"}
                  </span>
                  <ChevronDown
                    size={14}
                    aria-hidden="true"
                    className={`text-[#475569] transition-transform duration-150 ${
                      cookiesOpen ? "rotate-180" : ""
                    }`}
                  />
                </button>

                {hasCookies ? (
                  <div className="inline-flex items-center gap-2 text-[13px]">
                    <span className="text-[#15803d] font-medium tabular-nums">
                      {Math.max(1, Math.round(cookiesByteCount / 1024))} KB · memory only
                    </span>
                    <button
                      type="button"
                      onClick={handleClearCookies}
                      className="text-[13px] font-medium text-[#b91c1c] hover:underline cursor-pointer"
                    >
                      Clear
                    </button>
                  </div>
                ) : null}
              </div>

              {cookiesOpen ? (
                <div className="dl-reveal mt-2 rounded-xl border border-[#e2e8f0] bg-[#f8fafc] p-3.5 space-y-2.5 text-left">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label
                      htmlFor="cookies-txt-input"
                      className="text-[13px] font-medium text-[#334155]"
                    >
                      Netscape cookies.txt (memory only, never stored)
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        ref={cookieFileRef}
                        type="file"
                        accept=".txt,text/plain"
                        onChange={(e) => void handleCookiesFileChange(e)}
                        className="sr-only"
                        id="cookies-file-input"
                      />
                      <label
                        htmlFor="cookies-file-input"
                        className="inline-flex items-center gap-1.5 min-h-[34px] px-3 rounded-lg border border-[#e2e8f0] bg-white hover:bg-[#f1f5f9] text-[13px] font-medium text-[#334155] transition-colors duration-150 cursor-pointer"
                      >
                        <FileUp size={14} aria-hidden="true" />
                        <span>Load file</span>
                      </label>
                      {hasCookies ? (
                        <button
                          type="button"
                          onClick={handleClearCookies}
                          className="inline-flex items-center gap-1 min-h-[34px] px-3 rounded-lg border border-[#fecaca] bg-white hover:bg-[#fef2f2] text-[13px] font-medium text-[#b91c1c] transition-colors duration-150 cursor-pointer"
                        >
                          <X size={14} aria-hidden="true" />
                          <span>Reset</span>
                        </button>
                      ) : null}
                    </div>
                  </div>

                  <textarea
                    id="cookies-txt-input"
                    rows={4}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder={"# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t..."}
                    value={cookiesTxt}
                    onChange={(e) => handleCookiesTextChange(e.target.value)}
                    className="w-full rounded-lg border border-[#e2e8f0] bg-white px-3 py-2 text-[13px] font-mono text-[#0f172a] placeholder:text-[#64748b] focus:outline-none focus:border-[#2563eb] resize-y"
                  />

                  {cookiesError ? (
                    <p role="alert" className="text-[13px] text-[#b91c1c]">
                      {cookiesError}
                    </p>
                  ) : null}

                  <p className="text-[13px] text-[#475569] leading-relaxed">
                    Kept in memory only and sent directly to your local helper on 127.0.0.1.{" "}
                    <span className="font-medium text-[#0f172a]">Windows note:</span>{" "}
                    Chrome, Edge, and Brave use App-Bound Encryption on Windows, so automatic browser cookie extraction cannot decrypt them. Use Firefox or export cookies with the{" "}
                    <span className="font-medium text-[#0f172a]">Get cookies.txt LOCALLY</span>{" "}
                    extension.
                  </p>
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
