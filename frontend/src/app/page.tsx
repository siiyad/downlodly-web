"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import { HistoryDrawer } from "@/components/HistoryDrawer";
import { StreamIntake, type IntakeMode } from "@/components/StreamIntake";
import { StreamWorkbench } from "@/components/StreamWorkbench";
import { TopBar } from "@/components/TopBar";

const LocalFileWorkbench = dynamic(
  () =>
    import("@/components/LocalFileWorkbench").then(
      (mod) => mod.LocalFileWorkbench,
    ),
  { ssr: false },
);
import {
  ApiClientError,
  cancelJob,
  createJob,
  deleteJob,
  downloadOneTimeJobFile,
  getJob,
  inspectMediaUrl,
  isMobileBrowser,
  streamDirectDownload,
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
  DirectStreamState,
  JobDeliveryStatus,
  JobRecord,
  ProbeResponse,
  StreamDownloadRequest,
  StructuredErrorDetail,
} from "@/lib/types";

export default function HomePage() {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<JobRecord[]>([]);
  const [intakeMode, setIntakeMode] = useState<IntakeMode>("link");
  const [localFile, setLocalFile] = useState<File | null>(null);

  const [urlInput, setUrlInput] = useState("");
  const [isProbing, setIsProbing] = useState(false);
  const [probeError, setProbeError] = useState<StructuredErrorDetail | null>(null);
  const [probeData, setProbeData] = useState<ProbeResponse | null>(null);

  const [activeJob, setActiveJob] = useState<JobRecord | null>(null);
  const [jobTokens, setJobTokens] = useState<Record<string, string>>({});
  const [jobDeliveryStatus, setJobDeliveryStatus] =
    useState<JobDeliveryStatus>("idle");
  const [jobDeliveryMessage, setJobDeliveryMessage] = useState<string | null>(
    null,
  );
  const [directStream, setDirectStream] = useState<DirectStreamState | null>(
    null,
  );

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isWakingEngine, setIsWakingEngine] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const activeSubRef = useRef<(() => void) | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const wakingTimerRef = useRef<number | null>(null);
  const consumedJobIdsRef = useRef<Set<string>>(new Set());
  const activeBlobUrlRef = useRef<string | null>(null);

  const revokeActiveBlobUrl = useCallback(() => {
    if (activeBlobUrlRef.current) {
      URL.revokeObjectURL(activeBlobUrlRef.current);
      activeBlobUrlRef.current = null;
    }
  }, []);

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

  const abortDirectStream = useCallback(() => {
    if (streamAbortRef.current) {
      streamAbortRef.current.abort();
      streamAbortRef.current = null;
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
      abortDirectStream();
      revokeActiveBlobUrl();
    };
  }, [abortDirectStream, revokeActiveBlobUrl, stopSubscription, stopWakingTimer]);

  const deliverOneTimeJob = useCallback(async (job: JobRecord, token?: string) => {
    if (!job.outputs || job.outputs.length === 0) return;
    setJobDeliveryStatus("saving");
    setJobDeliveryMessage(null);

    try {
      const bundleZip = job.outputs.length > 1;
      const fallback = bundleZip
        ? `downlodly-${job.job_id}.zip`
        : job.outputs[0]?.filename || `downlodly-${job.job_id}`;
      await downloadOneTimeJobFile(job.job_id, {
        fallbackFilename: fallback,
        bundleZip,
        token,
      });
      setJobDeliveryStatus("saved");
      setHistoryItems(upsertLocalHistory({ ...job, consumed: true }));
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 410) {
        setJobDeliveryStatus("expired");
        setJobDeliveryMessage("This file has already been saved to your device and cleared from the server.");
        setHistoryItems(upsertLocalHistory({ ...job, consumed: true }));
      } else {
        consumedJobIdsRef.current.delete(job.job_id);
        setJobDeliveryStatus("error");
        setJobDeliveryMessage(
          err instanceof Error
            ? err.message
            : "Could not start download. Tap Save to Device to retry.",
        );
      }
    }
  }, []);

  const handleMarkJobSaved = useCallback((job: JobRecord) => {
    consumedJobIdsRef.current.add(job.job_id);
    setJobDeliveryStatus("saved");
    setJobDeliveryMessage(null);
    setHistoryItems(upsertLocalHistory({ ...job, consumed: true }));
  }, []);

  async function handleInspect(targetUrl: string) {
    stopSubscription();
    abortDirectStream();
    revokeActiveBlobUrl();
    setActiveJob(null);
    setDirectStream(null);
    setJobDeliveryStatus("idle");
    setJobDeliveryMessage(null);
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

  async function handleStartStreamDownload(
    payload: StreamDownloadRequest,
    meta: { title: string; container: string; formatLabel: string },
  ) {
    stopSubscription();
    abortDirectStream();
    revokeActiveBlobUrl();
    setActiveJob(null);
    setJobDeliveryStatus("idle");
    setJobDeliveryMessage(null);
    setSubmitError(null);
    setIsSubmitting(true);
    startWakingTimer();

    const controller = new AbortController();
    streamAbortRef.current = controller;
    const streamId = `stream-${Date.now().toString(36)}`;

    setDirectStream({
      id: streamId,
      title: meta.title,
      formatLabel: meta.formatLabel,
      container: meta.container,
      status: "streaming",
      loadedBytes: 0,
      totalBytes: null,
    });

    try {
      const result = await streamDirectDownload(payload, {
        fallbackFilename: meta.title,
        signal: controller.signal,
        onProgress: (loadedBytes, totalBytes) => {
          stopWakingTimer();
          setIsSubmitting(false);
          setDirectStream((prev) =>
            prev && prev.id === streamId
              ? { ...prev, loadedBytes, totalBytes }
              : prev,
          );
        },
      });

      activeBlobUrlRef.current = result.blobUrl;
      setDirectStream((prev) =>
        prev && prev.id === streamId
          ? {
              ...prev,
              status: "completed",
              loadedBytes: result.bytes,
              totalBytes: result.bytes,
              filename: result.filename,
              blobUrl: result.blobUrl,
            }
          : prev,
      );

      const nowIso = new Date().toISOString();
      const historyEntry: JobRecord = {
        job_id: streamId,
        status: "completed",
        mode: payload.kind === "audio" ? "audio" : "video",
        container: meta.container.toLowerCase(),
        title: meta.title,
        percent: 100,
        speed_bps: null,
        eta_seconds: 0,
        downloaded_bytes: result.bytes,
        total_bytes: result.bytes,
        current_item_index: 1,
        total_items: 1,
        items: [],
        outputs: [
          {
            relative_path: result.filename,
            filename: result.filename,
            size_bytes: result.bytes,
            mime_type: result.mimeType,
            sha256: "",
            embedded_tags: {},
          },
        ],
        zip_ready: false,
        zip_size_bytes: null,
        error: null,
        created_at: nowIso,
        updated_at: nowIso,
        expires_at: nowIso,
        organization_template: "flat",
        fromLocalHistory: true,
        consumed: true,
      };
      setHistoryItems(upsertLocalHistory(historyEntry));
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setDirectStream((prev) =>
          prev && prev.id === streamId ? { ...prev, status: "cancelled" } : prev,
        );
      } else {
        const detail: StructuredErrorDetail =
          err instanceof ApiClientError
            ? err.toStructured()
            : {
                code: "STREAM_ERROR",
                title: "Stream interrupted",
                message: "Could not finish streaming this media item. Try again shortly.",
              };
        setDirectStream((prev) =>
          prev && prev.id === streamId
            ? { ...prev, status: "failed", error: detail }
            : prev,
        );
      }
    } finally {
      if (streamAbortRef.current === controller) {
        streamAbortRef.current = null;
      }
      stopWakingTimer();
      setIsSubmitting(false);
    }
  }

  async function handleStartTransfer(payload: CreateJobRequest) {
    setIsSubmitting(true);
    setSubmitError(null);
    setDirectStream(null);
    setJobDeliveryStatus("idle");
    setJobDeliveryMessage(null);
    stopSubscription();
    abortDirectStream();
    revokeActiveBlobUrl();
    startWakingTimer();

    try {
      const created = await createJob(payload);
      if (created.access_token) {
        setJobTokens((prev) => ({
          ...prev,
          [created.job_id]: created.access_token!,
        }));
      }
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
        expires_at: new Date(Date.now() + 180 * 1000).toISOString(),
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
          if (
            updated.status === "completed" &&
            updated.outputs.length > 0 &&
            !consumedJobIdsRef.current.has(updated.job_id)
          ) {
            consumedJobIdsRef.current.add(updated.job_id);
            setHistoryItems(upsertLocalHistory(updated));
            if (!isMobileBrowser()) {
              void deliverOneTimeJob(updated, created.access_token);
            }
          } else {
            setHistoryItems(upsertLocalHistory(updated));
          }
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
    if (!jobId.startsWith("stream-")) {
      void deleteJob(jobId).catch(() => undefined);
    }
    setHistoryItems(removeFromLocalHistory(jobId));
  }

  function handleClearHistory() {
    clearLocalHistory();
    setHistoryItems([]);
  }

  function handleResetHome() {
    stopSubscription();
    abortDirectStream();
    revokeActiveBlobUrl();
    setActiveJob(null);
    setDirectStream(null);
    setJobDeliveryStatus("idle");
    setJobDeliveryMessage(null);
    setProbeData(null);
    setProbeError(null);
    setSubmitError(null);
    setUrlInput("");
    setLocalFile(null);
  }

  const hasWorkspace =
    intakeMode === "link"
      ? Boolean(probeData || isProbing || activeJob || directStream)
      : Boolean(localFile);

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
            mode={intakeMode}
            onChangeMode={setIntakeMode}
            url={urlInput}
            onChangeUrl={setUrlInput}
            onInspect={handleInspect}
            isProbing={isProbing}
            isWakingEngine={isWakingEngine}
            error={probeError}
            onClearError={() => setProbeError(null)}
          />

          {intakeMode === "link" ? (
            <StreamWorkbench
              key={probeData?.url ?? "empty"}
              probe={probeData}
              activeJob={activeJob}
              activeJobToken={activeJob ? jobTokens[activeJob.job_id] : undefined}
              jobDeliveryStatus={jobDeliveryStatus}
              jobDeliveryMessage={jobDeliveryMessage}
              directStream={directStream}
              isProbing={isProbing}
              isWakingEngine={isWakingEngine}
              isSubmitting={isSubmitting}
              submitError={submitError}
              onStartTransfer={handleStartTransfer}
              onStartStreamDownload={handleStartStreamDownload}
              onMarkJobSaved={handleMarkJobSaved}
              onCancelDirectStream={abortDirectStream}
              onCancelJob={handleCancelJob}
              onResetJobView={() => {
                stopSubscription();
                abortDirectStream();
                revokeActiveBlobUrl();
                setActiveJob(null);
                setDirectStream(null);
                setJobDeliveryStatus("idle");
                setJobDeliveryMessage(null);
              }}
            />
          ) : (
            <LocalFileWorkbench
              selectedFile={localFile}
              onSelectFile={setLocalFile}
              onRecordHistory={(entry) =>
                setHistoryItems(upsertLocalHistory(entry))
              }
            />
          )}
        </div>
      </main>

      <footer className="py-5 px-4 text-center border-t border-[#e2e8f0]">
        <p className="text-xs font-medium text-[#64748b]">Downlodly</p>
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
