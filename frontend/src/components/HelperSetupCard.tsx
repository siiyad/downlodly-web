"use client";

import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  Copy,
  KeyRound,
  RefreshCw,
  ShieldOff,
  Terminal,
  Upload,
} from "lucide-react";
import { useState, type FormEvent } from "react";
import {
  getHelperPairCommand,
  getHelperServeUiCommand,
  getHelperStartCommand,
  parseManualPairingInput,
  saveHelperPairing,
} from "@/lib/helper-config";
import type { HelperConnectionState, HelperSetupReason } from "@/lib/types";

interface HelperSetupCardProps {
  connection: HelperConnectionState;
  pairingError?: string | null;
  onRetry: () => void;
  onPaired: () => void;
  onSwitchToLocalFile: () => void;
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
    <div className="flex items-center justify-between gap-2 rounded-xl border border-[#e2e8f0] bg-[#f8fafc] px-3 py-2">
      <code
        aria-label={label}
        className="text-xs font-mono text-[#0f172a] overflow-x-auto whitespace-nowrap"
      >
        {command}
      </code>
      <button
        type="button"
        onClick={() => void handleCopy()}
        aria-label={`Copy ${label}`}
        className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-[#475569] hover:text-[#0f172a] hover:bg-white border border-transparent hover:border-[#e2e8f0] transition-colors duration-150 shrink-0 cursor-pointer"
      >
        {copied ? (
          <Check size={14} aria-hidden="true" className="text-[#15803d]" />
        ) : (
          <Copy size={14} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

const REASON_META: Record<
  HelperSetupReason,
  {
    title: string;
    description: string;
    tone: "neutral" | "warning" | "error";
    badge: string;
  }
> = {
  not_running: {
    title: "Local helper not running",
    description:
      "Start the Downlodly helper on your computer so link downloads run directly through your own network.",
    tone: "neutral",
    badge: "Offline",
  },
  pairing_needed: {
    title: "Connect your local helper",
    description:
      "Pair this browser once with your local helper. No background requests are sent until you pair or check connection.",
    tone: "neutral",
    badge: "Pairing required",
  },
  permission_blocked: {
    title: "Local network access blocked",
    description:
      "Your browser denied access to apps on this device (loopback network). Allow it in site settings to connect from this page.",
    tone: "warning",
    badge: "Permission blocked",
  },
  safari_unsupported: {
    title: "Open the helper directly in Safari",
    description:
      "Safari prevents HTTPS sites from talking to http://127.0.0.1. Run the helper in local UI mode and open it on the same origin.",
    tone: "warning",
    badge: "Safari",
  },
  outdated_protocol: {
    title: "Helper update required",
    description:
      "The running local helper uses a different protocol version than this web app. Update and restart it to continue.",
    tone: "error",
    badge: "Update needed",
  },
};

export function HelperSetupCard({
  connection,
  pairingError,
  onRetry,
  onPaired,
  onSwitchToLocalFile,
}: HelperSetupCardProps) {
  const [manualOpen, setManualOpen] = useState(false);
  const [manualInput, setManualInput] = useState("");
  const [manualError, setManualError] = useState<string | null>(null);

  if (connection.status === "connected" || connection.status === "idle") {
    return null;
  }

  const isChecking = connection.status === "checking";
  const reason: HelperSetupReason =
    connection.status === "checking" ? "not_running" : connection.status;
  const meta = REASON_META[reason];
  const port = connection.port;
  const startCmd = getHelperStartCommand(port);
  const pairCmd = getHelperPairCommand(port, connection.sameOrigin);
  const serveUiCmd = getHelperServeUiCommand(port);
  const localUiUrl = `http://127.0.0.1:${port}`;

  const containerClasses =
    meta.tone === "error"
      ? "border-[#fecaca] bg-white"
      : meta.tone === "warning"
        ? "border-[#fde68a] bg-white"
        : "border-[#e2e8f0] bg-white";

  const badgeClasses =
    meta.tone === "error"
      ? "bg-[#fef2f2] text-[#b91c1c] border-[#fecaca]"
      : meta.tone === "warning"
        ? "bg-[#fffbeb] text-[#b45309] border-[#fde68a]"
        : "bg-[#f8fafc] text-[#334155] border-[#e2e8f0]";

  const iconClasses =
    meta.tone === "error"
      ? "bg-[#fef2f2] text-[#b91c1c] border-[#fecaca]"
      : meta.tone === "warning"
        ? "bg-[#fffbeb] text-[#b45309] border-[#fde68a]"
        : "bg-[#eff6ff] text-[#2563eb] border-[#bfdbfe]";

  function renderIcon() {
    switch (reason) {
      case "pairing_needed":
        return <KeyRound size={18} aria-hidden="true" />;
      case "permission_blocked":
        return <ShieldOff size={18} aria-hidden="true" />;
      case "safari_unsupported":
      case "outdated_protocol":
        return <AlertTriangle size={18} aria-hidden="true" />;
      default:
        return <Terminal size={18} aria-hidden="true" />;
    }
  }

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

  return (
    <section
      aria-live="polite"
      aria-labelledby="helper-setup-title"
      className={`dl-reveal rounded-2xl border ${containerClasses} p-5 sm:p-6 shadow-[0_1px_3px_rgba(15,23,42,0.04)] space-y-4`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <span
            className={`inline-flex items-center justify-center w-9 h-9 rounded-xl border shrink-0 mt-0.5 ${iconClasses}`}
          >
            {renderIcon()}
          </span>
          <div className="space-y-1 min-w-0">
            <h2
              id="helper-setup-title"
              className="text-sm sm:text-base font-semibold text-[#0f172a]"
            >
              {isChecking ? "Checking local helper..." : meta.title}
            </h2>
            <p className="text-xs sm:text-sm text-[#475569] leading-relaxed">
              {connection.message || meta.description}
            </p>
          </div>
        </div>

        <span
          className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-medium border shrink-0 ${badgeClasses}`}
        >
          {isChecking ? "Checking" : meta.badge}
        </span>
      </div>

      {pairingError ? (
        <div
          role="alert"
          className="rounded-xl border border-[#fecaca] bg-[#fef2f2] px-3.5 py-2.5 text-xs text-[#991b1b]"
        >
          {pairingError}
        </div>
      ) : null}

      {reason === "not_running" && !isChecking ? (
        <div className="space-y-2.5">
          <p className="text-xs font-medium text-[#334155]">
            Start the helper on port <span className="font-mono">{port}</span>:
          </p>
          <CommandSnippet command={startCmd} label="start helper command" />
          <p className="text-xs text-[#64748b]">
            Missing dependencies? Run{" "}
            <code className="font-mono text-[#334155]">downlodly-helper doctor</code>{" "}
            to verify <code className="font-mono text-[#334155]">ffmpeg</code>,{" "}
            <code className="font-mono text-[#334155]">yt-dlp</code>, and your save folder.
          </p>
        </div>
      ) : null}

      {reason === "pairing_needed" && !isChecking ? (
        <div className="space-y-2.5">
          <p className="text-xs font-medium text-[#334155]">
            Start and open the one-click pairing link:
          </p>
          <CommandSnippet command={startCmd} label="start helper command" />
          <CommandSnippet command={pairCmd} label="pair helper command" />

          <div className="pt-1">
            <button
              type="button"
              aria-expanded={manualOpen}
              onClick={() => {
                setManualOpen((prev) => !prev);
                setManualError(null);
              }}
              className="text-xs font-medium text-[#2563eb] hover:underline cursor-pointer"
            >
              {manualOpen ? "Hide manual pairing" : "Paste pairing link or token manually"}
            </button>

            {manualOpen ? (
              <form onSubmit={handleManualPair} className="mt-2.5 space-y-2">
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
                    className="flex-1 min-w-0 min-h-[38px] px-3 rounded-lg border border-[#e2e8f0] bg-white text-xs font-mono text-[#0f172a] placeholder:text-[#94a3b8] focus:outline-none focus:border-[#2563eb]"
                  />
                  <button
                    type="submit"
                    className="inline-flex items-center justify-center min-h-[38px] px-4 rounded-lg bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-xs font-semibold transition-colors duration-150 shrink-0 cursor-pointer"
                  >
                    Pair
                  </button>
                </div>
                {manualError ? (
                  <p role="alert" className="text-xs text-[#b91c1c]">
                    {manualError}
                  </p>
                ) : null}
              </form>
            ) : null}
          </div>
        </div>
      ) : null}

      {reason === "permission_blocked" && !isChecking ? (
        <div className="space-y-2.5">
          <ol className="list-decimal list-inside space-y-1 text-xs text-[#334155] leading-relaxed">
            <li>Click the site settings icon in your browser address bar.</li>
            <li>
              Set <span className="font-semibold">Local network</span> /{" "}
              <span className="font-semibold">Apps on device</span> to{" "}
              <span className="font-semibold">Allow</span>.
            </li>
            <li>Click Retry Connection below (or reload this page).</li>
          </ol>
          <p className="text-xs text-[#64748b]">
            Alternatively, serve the UI directly from your helper to avoid cross-origin prompts:
          </p>
          <CommandSnippet command={serveUiCmd} label="serve UI command" />
        </div>
      ) : null}

      {reason === "safari_unsupported" && !isChecking ? (
        <div className="space-y-2.5">
          <p className="text-xs font-medium text-[#334155]">
            Run the helper with same-origin UI mode:
          </p>
          <CommandSnippet command={serveUiCmd} label="Safari serve UI command" />
          <a
            href={localUiUrl}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[#2563eb] hover:underline"
          >
            <span>Open {localUiUrl}</span>
            <ArrowUpRight size={13} aria-hidden="true" />
          </a>
        </div>
      ) : null}

      {reason === "outdated_protocol" && !isChecking ? (
        <div className="space-y-2.5">
          <p className="text-xs font-medium text-[#334155]">
            Update the helper, then restart it:
          </p>
          <CommandSnippet
            command="downlodly-helper update"
            label="update helper command"
          />
          <CommandSnippet command={startCmd} label="restart helper command" />
        </div>
      ) : null}

      <div className="pt-2 border-t border-[#e2e8f0] flex flex-wrap items-center justify-between gap-2.5">
        <button
          type="button"
          onClick={onSwitchToLocalFile}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-[#475569] hover:text-[#0f172a] transition-colors duration-150 cursor-pointer"
        >
          <Upload size={13} aria-hidden="true" />
          <span>Local File mode works with no helper required</span>
        </button>

        <button
          type="button"
          disabled={isChecking}
          onClick={onRetry}
          className="inline-flex items-center justify-center gap-1.5 min-h-[36px] px-4 rounded-lg border border-[#e2e8f0] bg-white hover:bg-[#f8fafc] disabled:opacity-60 text-xs font-semibold text-[#0f172a] transition-colors duration-150 cursor-pointer disabled:cursor-not-allowed"
        >
          <RefreshCw
            size={13}
            aria-hidden="true"
            className={isChecking ? "animate-spin" : ""}
          />
          <span>
            {reason === "pairing_needed" && !connection.message
              ? "Check Connection"
              : "Retry Connection"}
          </span>
        </button>
      </div>
    </section>
  );
}
