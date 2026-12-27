"use client";

import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  Download,
  Info,
  RefreshCw,
  Upload,
  X,
} from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import {
  DesktopDownloadNote,
  DesktopOtherVersionsList,
  OtherVersionsToggle,
  useDesktopPlatform,
} from "@/components/DesktopDownloadControls";
import {
  DESKTOP_DEEP_LINK_URL,
  getDesktopDownloadOption,
  getHelperPairCommand,
  getHelperServeUiCommand,
  getHelperStartCommand,
  parseManualPairingInput,
  saveHelperPairing,
  type DesktopDownloadOption,
} from "@/lib/helper-config";
import type { HelperConnectionState, HelperSetupReason } from "@/lib/types";

interface HelperSetupCardProps {
  connection: HelperConnectionState;
  pairingError?: string | null;
  onRetry: () => void;
  onPaired: () => void;
  onSwitchToLocalFile: () => void;
  onDismiss: () => void;
}

function CommandSnippet({
  command,
  label,
}: {
  command: string;
  label: string;
}) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be blocked in restricted contexts
    }
  }

  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-1.5">
      <code
        aria-label={label}
        className="text-[13px] font-mono text-ink overflow-x-auto whitespace-nowrap"
      >
        {command}
      </code>
      <button
        type="button"
        onClick={() => void handleCopy()}
        aria-label={`Copy ${label}`}
        className="inline-flex items-center justify-center w-7 h-7 rounded-md text-muted-strong hover:text-ink hover:bg-surface transition-colors duration-150 shrink-0 cursor-pointer"
      >
        {copied ? (
          <Check size={13} aria-hidden="true" className="text-success" />
        ) : (
          <Copy size={13} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

const REASON_COPY: Record<
  HelperSetupReason,
  {
    title: string;
    description: string;
  }
> = {
  not_running: {
    title: "Connect the desktop helper to fetch links",
    description:
      "Open the Downlodly desktop app and try again, or switch to Local file.",
  },
  pairing_needed: {
    title: "Pair this browser to fetch links",
    description:
      "Link downloads run through the Downlodly desktop helper on your computer. Complete the one-time setup to connect this browser.",
  },
  permission_blocked: {
    title: "Allow local access in your browser",
    description:
      "Your browser blocked this page from reaching the Downlodly helper on your device. Allow access in site settings, then try again.",
  },
  safari_unsupported: {
    title: "Open Downlodly in a supported browser",
    description:
      "Safari doesn’t let this page connect directly to the desktop helper. Use Chrome, Edge, or Firefox, or open the helper directly.",
  },
  outdated_protocol: {
    title: "Update your desktop helper",
    description:
      "The helper app on your computer needs a quick update to work with this page.",
  },
};

export function HelperSetupCard({
  connection,
  pairingError,
  onRetry,
  onPaired,
  onSwitchToLocalFile,
  onDismiss,
}: HelperSetupCardProps) {
  const platform = useDesktopPlatform();
  const primaryOption = getDesktopDownloadOption(platform);
  const [otherOpen, setOtherOpen] = useState<boolean>(() => !primaryOption);
  const [downloadNote, setDownloadNote] = useState<string | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualInput, setManualInput] = useState("");
  const [manualError, setManualError] = useState<string | null>(null);
  const versionsId = useId();

  if (connection.status === "connected") {
    return null;
  }

  const isChecking = connection.status === "checking";
  const reason: HelperSetupReason =
    connection.status === "checking" || connection.status === "idle"
      ? "not_running"
      : connection.status;
  const copy = REASON_COPY[reason];
  const port = connection.port;
  const startCmd = getHelperStartCommand(port);
  const pairCmd = getHelperPairCommand(port, connection.sameOrigin);
  const serveUiCmd = getHelperServeUiCommand(port);
  const localUiUrl = `http://127.0.0.1:${port}`;

  function handleManualPair(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const { config, error } = parseManualPairingInput(manualInput, port);
    if (error || !config) {
      setManualError(error || "Invalid pairing token.");
      return;
    }
    const saved = saveHelperPairing(config);
    if (!saved) {
      setManualError("Could not store pairing token in this browser.");
      return;
    }
    setManualError(null);
    setManualInput("");
    setManualOpen(false);
    onPaired();
  }

  function handleDownloadClick(option: DesktopDownloadOption) {
    setDownloadNote(option.postClickNote);
  }

  return (
    <section
      aria-live="polite"
      aria-labelledby="helper-prompt-title"
      className="dl-reveal rounded-xl border border-border bg-card p-4 sm:p-5 shadow-[0_2px_10px_-2px_rgba(15,23,42,0.06)] space-y-3.5 text-left"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <span className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-accent-soft text-accent border border-accent-border shrink-0 mt-0.5">
            <Info size={16} aria-hidden="true" />
          </span>
          <div className="space-y-1 min-w-0">
            <h2
              id="helper-prompt-title"
              className="text-[15px] font-semibold text-ink"
            >
              {isChecking ? "Checking connection..." : copy.title}
            </h2>
            <p className="text-sm text-muted-strong leading-relaxed">
              {pairingError || copy.description}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss message"
          className="inline-flex items-center justify-center w-7 h-7 rounded-lg text-muted hover:text-ink hover:bg-surface transition-colors duration-150 shrink-0 cursor-pointer"
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2.5 pt-0.5">
        {primaryOption ? (
          <a
            href={primaryOption.url}
            download={primaryOption.filename}
            onClick={() => handleDownloadClick(primaryOption)}
            className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-4 rounded-lg bg-accent hover:bg-accent-hover text-white text-sm font-semibold transition-colors duration-150 no-underline"
          >
            <Download size={15} aria-hidden="true" />
            <span>{primaryOption.label}</span>
          </a>
        ) : (
          <button
            type="button"
            aria-expanded={otherOpen}
            aria-controls={versionsId}
            onClick={() => setOtherOpen((prev) => !prev)}
            className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-4 rounded-lg bg-accent hover:bg-accent-hover text-white text-sm font-semibold transition-colors duration-150 cursor-pointer"
          >
            <Download size={15} aria-hidden="true" />
            <span>Download Desktop App</span>
          </button>
        )}

        <a
          href={DESKTOP_DEEP_LINK_URL}
          className="inline-flex items-center gap-1 min-h-[40px] px-2.5 rounded-lg text-[13px] font-medium text-accent hover:text-accent-text hover:bg-accent-soft transition-colors duration-150 no-underline"
        >
          <span>Open installed app</span>
          <ArrowUpRight size={14} aria-hidden="true" />
        </a>

        <button
          type="button"
          disabled={isChecking}
          onClick={onRetry}
          className="ml-auto inline-flex items-center justify-center gap-1.5 min-h-[38px] px-3.5 rounded-lg border border-border bg-card hover:bg-surface disabled:opacity-60 text-[13px] font-medium text-ink transition-colors duration-150 cursor-pointer disabled:cursor-not-allowed"
        >
          <RefreshCw
            size={13}
            aria-hidden="true"
            className={isChecking ? "animate-spin" : ""}
          />
          <span>Try again</span>
        </button>
      </div>

      {downloadNote ? <DesktopDownloadNote message={downloadNote} /> : null}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-2 border-t border-border">
        <OtherVersionsToggle
          open={otherOpen}
          controlsId={versionsId}
          onToggle={() => setOtherOpen((prev) => !prev)}
        />

        <button
          type="button"
          aria-expanded={setupOpen}
          onClick={() => setSetupOpen((prev) => !prev)}
          className="inline-flex items-center gap-1 text-[13px] font-medium text-ink-2 hover:text-ink transition-colors duration-150 cursor-pointer"
        >
          <span>Setup instructions</span>
          <ChevronDown
            size={14}
            aria-hidden="true"
            className={`transition-transform duration-150 ${
              setupOpen ? "rotate-180" : ""
            }`}
          />
        </button>

        <button
          type="button"
          onClick={onSwitchToLocalFile}
          className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-2 hover:text-ink transition-colors duration-150 cursor-pointer"
        >
          <Upload size={14} aria-hidden="true" />
          <span>Use Local File</span>
        </button>
      </div>

      {otherOpen ? (
        <DesktopOtherVersionsList
          id={versionsId}
          detectedPlatform={platform}
          onSelectDownload={handleDownloadClick}
        />
      ) : null}

      {setupOpen ? (
        <div className="dl-reveal rounded-xl border border-border bg-surface p-3.5 space-y-3">
          {reason === "not_running" ? (
            <div className="space-y-2">
              <p className="text-[13px] font-medium text-ink-2">
                Start the helper on port <span className="tabular-nums font-semibold">{port}</span>:
              </p>
              <CommandSnippet command={startCmd} label="start helper command" />
              <p className="text-[13px] text-muted-strong leading-relaxed">
                Missing dependencies? Run{" "}
                <code className="font-mono text-ink">downlodly-helper doctor</code>{" "}
                to check <code className="font-mono text-ink">ffmpeg</code>,{" "}
                <code className="font-mono text-ink">yt-dlp</code>, and your save folder.
              </p>
            </div>
          ) : null}

          {reason === "pairing_needed" ? (
            <div className="space-y-2">
              <p className="text-[13px] font-medium text-ink-2">
                Start the helper and open the one-click pairing link:
              </p>
              <CommandSnippet command={startCmd} label="start helper command" />
              <CommandSnippet command={pairCmd} label="pair helper command" />
            </div>
          ) : null}

          {reason === "permission_blocked" ? (
            <div className="space-y-2">
              <ol className="list-decimal list-inside space-y-1 text-[13px] text-ink-2 leading-relaxed">
                <li>Click the site settings icon in your browser address bar.</li>
                <li>
                  Set <span className="font-semibold">Local network</span> /{" "}
                  <span className="font-semibold">Apps on device</span> to{" "}
                  <span className="font-semibold">Allow</span>.
                </li>
                <li>Click Try again above (or reload this page).</li>
              </ol>
              <p className="text-[13px] text-muted-strong">
                Or serve the UI directly from the helper to avoid cross-origin prompts:
              </p>
              <CommandSnippet command={serveUiCmd} label="serve UI command" />
            </div>
          ) : null}

          {reason === "safari_unsupported" ? (
            <div className="space-y-2">
              <p className="text-[13px] font-medium text-ink-2">
                Run the helper with built-in UI:
              </p>
              <CommandSnippet command={serveUiCmd} label="Safari serve UI command" />
              <a
                href={localUiUrl}
                className="inline-flex items-center gap-1 text-[13px] font-medium text-accent hover:underline"
              >
                <span>Open {localUiUrl}</span>
                <ArrowUpRight size={14} aria-hidden="true" />
              </a>
            </div>
          ) : null}

          {reason === "outdated_protocol" ? (
            <div className="space-y-2">
              <p className="text-[13px] font-medium text-ink-2">
                Update the helper, then restart it:
              </p>
              <CommandSnippet
                command="downlodly-helper update"
                label="update helper command"
              />
              <CommandSnippet command={startCmd} label="restart helper command" />
            </div>
          ) : null}

          <div className="pt-2 border-t border-border space-y-2">
            <button
              type="button"
              aria-expanded={manualOpen}
              onClick={() => {
                setManualOpen((prev) => !prev);
                setManualError(null);
              }}
              className="text-[13px] font-medium text-ink-2 hover:text-ink hover:underline cursor-pointer"
            >
              {manualOpen
                ? "Hide manual pairing"
                : "Paste pairing link or token manually"}
            </button>

            {manualOpen ? (
              <form onSubmit={handleManualPair} className="space-y-2">
                <label htmlFor="manual-pairing-input" className="sr-only">
                  Pairing link or token
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    id="manual-pairing-input"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="Paste #helper_token=...&port=17860 link or token"
                    value={manualInput}
                    onChange={(e) => {
                      setManualInput(e.target.value);
                      if (manualError) setManualError(null);
                    }}
                    className="flex-1 min-w-0 min-h-[40px] px-3 rounded-lg border border-border bg-card text-[13px] font-mono text-ink placeholder:text-muted focus:outline-none focus:border-accent"
                  />
                  <button
                    type="submit"
                    className="inline-flex items-center justify-center min-h-[40px] px-4 rounded-lg bg-accent hover:bg-accent-hover text-white text-sm font-semibold transition-colors duration-150 shrink-0 cursor-pointer"
                  >
                    Pair
                  </button>
                </div>
                {manualError ? (
                  <p role="alert" className="text-[13px] text-error">
                    {manualError}
                  </p>
                ) : null}
              </form>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
