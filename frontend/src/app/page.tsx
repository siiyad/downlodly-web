"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { HistoryDrawer } from "@/components/HistoryDrawer";
import { StreamIntake } from "@/components/StreamIntake";
import { StreamWorkbench } from "@/components/StreamWorkbench";
import { TopBar } from "@/components/TopBar";
import {
  ApiClientError,
  cancelJob,
  createJob,
  deleteJob,
  getJob,
  inspectMediaUrl,
  subscribeJobEvents,
} from "@/lib/api";
import {
  clearLocalHistory,
  loadLocalHistory,
  removeFromLocalHistory,
  upsertLocalHistory,
} from "@/lib/history";
import type {
  CreateJobRequest,
  JobRecord,
  ProbeResponse,
  StructuredErrorDetail,
} from "@/lib/types";

export default function HomePage() {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<JobRecord[]>([]);

  const [urlInput, setUrlInput] = useState("");
  const [isProbing, setIsProbing] = useState(false);
  const [probeError, setProbeError] = useState<StructuredErrorDetail | null>(null);
  const [probeData, setProbeData] = useState<ProbeResponse | null>(null);

  const [activeJob, setActiveJob] = useState<JobRecord | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isWakingEngine, setIsWakingEngine] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const activeSubRef = useRef<(() => void) | null>(null);
  const wakingTimerRef = useRef<number | null>(null);

  const stopWakingTimer = useCallback(() => {
    if (wakingTimerRef.current !== null) {
      window.clearTimeout(wakingTimerRef.current);
      wakingTimerRef.current = null;
    }
    setIsWakingEngine(false);
  }, []);

  const startWakingTimer = useCallback(() => {
    stopWakingTimer();
    wakingTimerRef.current = window.setTimeout(() => {
      setIsWakingEngine(true);
    }, 3500);
  }, [stopWakingTimer]);

  const stopSubscription = useCallback(() => {
    if (activeSubRef.current) {
      activeSubRef.current();
      activeSubRef.current = null;
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setHistoryItems(loadLocalHistory());
    }, 0);
    return () => {
      window.clearTimeout(timer);
      stopWakingTimer();
      stopSubscription();
    };
  }, [stopSubscription, stopWakingTimer]);

  async function handleInspect(targetUrl: string) {
    stopSubscription();
    setActiveJob(null);
    setIsProbing(true);
    setProbeError(null);
    setSubmitError(null);
    startWakingTimer();

    try {
      const result = await inspectMediaUrl(targetUrl, true);
      setProbeData(result);
    } catch (err) {
      setProbeData(null);
      if (err instanceof ApiClientError) {
        setProbeError(err.toStructured());
      } else {
        setProbeError({
          code: "SERVICE_UNAVAILABLE",
          title: "Media service did not respond",
          message: "Could not inspect this URL right now. Please try again shortly.",
        });
      }
    } finally {
      stopWakingTimer();
      setIsProbing(false);
    }
  }

  async function handleStartTransfer(payload: CreateJobRequest) {
    setIsSubmitting(true);
    setSubmitError(null);
    stopSubscription();
    startWakingTimer();

    try {
      const created = await createJob(payload);
      const initialJob: JobRecord = {
        job_id: created.job_id,
        status: created.status,
        mode: payload.mode,
        container: payload.container,
        title:
          payload.organization.custom_title ||
          probeData?.title ||
          "Media download",
        percent: 0,
        speed_bps: null,
        eta_seconds: null,
        downloaded_bytes: 0,
        total_bytes: null,
        current_item_index: 1,
        total_items: payload.items?.length || 1,
        items: [],
        outputs: [],
        zip_ready: false,
        zip_size_bytes: null,
        error: null,
        created_at: created.created_at,
        updated_at: created.created_at,
        expires_at: new Date(Date.now() + 7200 * 1000).toISOString(),
        organization_template: payload.organization.folder_template,
      };
      setActiveJob(initialJob);

      const handleUpdate = (updated: JobRecord) => {
        setActiveJob(updated);
        if (
          updated.status === "completed" ||
          updated.status === "failed" ||
          updated.status === "cancelled"
        ) {
          stopSubscription();
          setHistoryItems(upsertLocalHistory(updated));
        }
      };

      activeSubRef.current = subscribeJobEvents(
        created.job_id,
        handleUpdate,
        () => {
          void getJob(created.job_id)
            .then(handleUpdate)
            .catch(() => {
              stopSubscription();
            });
        },
      );
    } catch (err) {
      if (err instanceof ApiClientError) {
        setSubmitError(`${err.title}: ${err.message}`);
      } else {
        setSubmitError("Could not start download right now. Please try again.");
      }
    } finally {
      stopWakingTimer();
      setIsSubmitting(false);
    }
  }

  async function handleCancelJob(jobId: string) {
    try {
      const updated = await cancelJob(jobId);
      setActiveJob(updated);
      stopSubscription();
      setHistoryItems(upsertLocalHistory(updated));
    } catch {
      // Ignore transient cancel failure
    }
  }

  function handleRemoveHistoryItem(jobId: string) {
    void deleteJob(jobId).catch(() => undefined);
    setHistoryItems(removeFromLocalHistory(jobId));
  }

  function handleClearHistory() {
    clearLocalHistory();
    setHistoryItems([]);
  }

  function handleResetHome() {
    stopSubscription();
    setActiveJob(null);
    setProbeData(null);
    setProbeError(null);
    setSubmitError(null);
    setUrlInput("");
  }

  const hasWorkspace = Boolean(probeData || isProbing || activeJob);

  return (
    <div id="top" className="min-h-dvh flex flex-col bg-white text-[#0f172a]">
      <TopBar
        historyCount={historyItems.length}
        onOpenHistory={() => setHistoryOpen(true)}
        onResetHome={handleResetHome}
      />

      <main
        className={`flex-1 flex flex-col items-center px-4 sm:px-6 ${
          hasWorkspace ? "pt-8 sm:pt-12 pb-16" : "justify-center py-12 sm:py-16"
        }`}
      >
        <div className="w-full max-w-2xl space-y-6">
          <StreamIntake
            url={urlInput}
            onChangeUrl={setUrlInput}
            onInspect={handleInspect}
            isProbing={isProbing}
            isWakingEngine={isWakingEngine}
            error={probeError}
            onClearError={() => setProbeError(null)}
          />

          <StreamWorkbench
            key={probeData?.url ?? "empty"}
            probe={probeData}
            activeJob={activeJob}
            isProbing={isProbing}
            isWakingEngine={isWakingEngine}
            isSubmitting={isSubmitting}
            submitError={submitError}
            onStartTransfer={handleStartTransfer}
            onCancelJob={handleCancelJob}
            onResetJobView={() => {
              stopSubscription();
              setActiveJob(null);
            }}
          />
        </div>
      </main>

      <footer className="py-5 px-4 text-center border-t border-[#e2e8f0]">
        <p className="text-xs text-[#64748b]">
          Downlodly — Open, non-DRM media utility.
        </p>
      </footer>

      <HistoryDrawer
        isOpen={historyOpen}
        items={historyItems}
        onClose={() => setHistoryOpen(false)}
        onRemoveItem={handleRemoveHistoryItem}
        onClearAll={handleClearHistory}
      />
    </div>
  );
}
