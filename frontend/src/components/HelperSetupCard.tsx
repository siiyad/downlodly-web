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
    <div className="flex items-center justify-between gap-2 rounded-lg border border-[#e2e8f0] bg-white px-3 py-1.5">
      <code
        aria-label={label}
        className="text-[13px] font-mono text-[#0f172a] overflow-x-auto whitespace-nowrap"
      >
        {command}
      </code>
      <button
        type="button"
        onClick={() => void handleCopy()}
        aria-label={`Copy ${label}`}
        className="inline-flex items-center justify-center w-7 h-7 rounded-md text-[#475569] hover:text-[#0f172a] hover:bg-[#f8fafc] transition-colors duration-150 shrink-0 cursor-pointer"
      >
        {copied ? (
          <Check size={13} aria-hidden="true" className="text-[#15803d]" />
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
      "Link downloads run through your own device instead of our servers. Open the helper app and try again, or switch to Local File mode.",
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
      className="dl-reveal rounded-xl border border-[#e2e8f0] bg-white p-4 sm:p-5 shadow-[0_2px_10px_-2px_rgba(15,23,42,0.06)] space-y-3.5 text-left"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <span className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-[#eff6ff] text-[#2563eb] border border-[#dbeafe] shrink-0 mt-0.5">
            <Info size={16} aria-hidden="true" />
          </span>
          <div className="space-y-1 min-w-0">
            <h2
              id="helper-prompt-title"
              className="text-[15px] font-semibold text-[#0f172a]"
            >
              {isChecking ? "Checking connection..." : copy.title}
            </h2>
            <p className="text-sm text-[#475569] leading-relaxed">
              {pairingError || copy.description}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss message"
          className="inline-flex items-center justify-center w-7 h-7 rounded-lg text-[#64748b] hover:text-[#0f172a] hover:bg-[#f8fafc] transition-colors duration-150 shrink-0 cursor-pointer"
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
            className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-4 rounded-lg bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-sm font-semibold transition-colors duration-150 no-underline"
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
            className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-4 rounded-lg bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-sm font-semibold transition-colors duration-150 cursor-pointer"
          >
            <Download size={15} aria-hidden="true" />
            <span>Download Desktop App</span>
          </button>
        )}

        <a
          href={DESKTOP_DEEP_LINK_URL}
          className="inline-flex items-center gap-1 min-h-[40px] px-2.5 rounded-lg text-[13px] font-medium text-[#2563eb] hover:text-[#1d4ed8] hover:bg-[#eff6ff] transition-colors duration-150 no-underline"
        >
          <span>Open installed app</span>
          <ArrowUpRight size={14} aria-hidden="true" />
        </a>

        <button
          type="button"
          disabled={isChecking}
          onClick={onRetry}
          className="ml-auto inline-flex items-center justify-center gap-1.5 min-h-[38px] px-3.5 rounded-lg border border-[#e2e8f0] bg-white hover:bg-[#f8fafc] disabled:opacity-60 text-[13px] font-medium text-[#0f172a] transition-colors duration-150 cursor-pointer disabled:cursor-not-allowed"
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

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-2 border-t border-[#e2e8f0]">
        <OtherVersionsToggle
          open={otherOpen}
          controlsId={versionsId}
          onToggle={() => setOtherOpen((prev) => !prev)}
        />

        <button
          type="button"
          aria-expanded={setupOpen}
          onClick={() => setSetupOpen((prev) => !prev)}
          className="inline-flex items-center gap-1 text-[13px] font-medium text-[#334155] hover:text-[#0f172a] transition-colors duration-150 cursor-pointer"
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
          className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[#334155] hover:text-[#0f172a] transition-colors duration-150 cursor-pointer"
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
        <div className="dl-reveal rounded-xl border border-[#e2e8f0] bg-[#f8fafc] p-3.5 space-y-3">
          {reason === "not_running" ? (
            <div className="space-y-2">
              <p className="text-[13px] font-medium text-[#334155]">
                Start the helper on port <span className="tabular-nums font-semibold">{port}</span>:
              </p>
              <CommandSnippet command={startCmd} label="start helper command" />
              <p className="text-[13px] text-[#475569] leading-relaxed">
                Missing dependencies? Run{" "}
                <code className="font-mono text-[#0f172a]">downlodly-helper doctor</code>{" "}
                to check <code className="font-mono text-[#0f172a]">ffmpeg</code>,{" "}
                <code className="font-mono text-[#0f172a]">yt-dlp</code>, and your save folder.
              </p>
            </div>
          ) : null}

          {reason === "pairing_needed" ? (
            <div className="space-y-2">
              <p className="text-[13px] font-medium text-[#334155]">
                Start the helper and open the one-click pairing link:
              </p>
              <CommandSnippet command={startCmd} label="start helper command" />
              <CommandSnippet command={pairCmd} label="pair helper command" />
            </div>
          ) : null}

          {reason === "permission_blocked" ? (
            <div className="space-y-2">
              <ol className="list-decimal list-inside space-y-1 text-[13px] text-[#334155] leading-relaxed">
                <li>Click the site settings icon in your browser address bar.</li>
                <li>
                  Set <span className="font-semibold">Local network</span> /{" "}
                  <span className="font-semibold">Apps on device</span> to{" "}
                  <span className="font-semibold">Allow</span>.
                </li>
                <li>Click Try again above (or reload this page).</li>
              </ol>
              <p className="text-[13px] text-[#475569]">
                Or serve the UI directly from the helper to avoid cross-origin prompts:
              </p>
              <CommandSnippet command={serveUiCmd} label="serve UI command" />
            </div>
          ) : null}

          {reason === "safari_unsupported" ? (
            <div className="space-y-2">
              <p className="text-[13px] font-medium text-[#334155]">
                Run the helper with same-origin UI mode:
              </p>
              <CommandSnippet command={serveUiCmd} label="Safari serve UI command" />
              <a
                href={localUiUrl}
                className="inline-flex items-center gap-1 text-[13px] font-medium text-[#2563eb] hover:underline"
              >
                <span>Open {localUiUrl}</span>
                <ArrowUpRight size={14} aria-hidden="true" />
              </a>
            </div>
          ) : null}

          {reason === "outdated_protocol" ? (
            <div className="space-y-2">
              <p className="text-[13px] font-medium text-[#334155]">
                Update the helper, then restart it:
              </p>
              <CommandSnippet
                command="downlodly-helper update"
                label="update helper command"
              />
              <CommandSnippet command={startCmd} label="restart helper command" />
            </div>
          ) : null}

          <div className="pt-2 border-t border-[#e2e8f0] space-y-2">
            <button
              type="button"
              aria-expanded={manualOpen}
              onClick={() => {
                setManualOpen((prev) => !prev);
                setManualError(null);
              }}
              className="text-[13px] font-medium text-[#334155] hover:text-[#0f172a] hover:underline cursor-pointer"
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
                    className="flex-1 min-w-0 min-h-[40px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-[13px] font-mono text-[#0f172a] placeholder:text-[#64748b] focus:outline-none focus:border-[#2563eb]"
                  />
                  <button
                    type="submit"
                    className="inline-flex items-center justify-center min-h-[40px] px-4 rounded-lg bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-sm font-semibold transition-colors duration-150 shrink-0 cursor-pointer"
                  >
                    Pair
                  </button>
                </div>
                {manualError ? (
                  <p role="alert" className="text-[13px] text-[#b91c1c]">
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
