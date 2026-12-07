"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { BackendSettingsDialog } from "@/components/BackendSettingsDialog";
import { QueueLedger } from "@/components/QueueLedger";
import { StreamIntake } from "@/components/StreamIntake";
import { StreamWorkbench } from "@/components/StreamWorkbench";
import { TopBar } from "@/components/TopBar";
import {
  cancelJob,
  createJob,
  deleteJob,
  fetchHealth,
  getDefaultApiBaseUrl,
  listJobs,
  loadSavedApiBaseUrl,
  probeMediaUrl,
  saveApiBaseUrl,
  subscribeJobEvents,
} from "@/lib/api";
import type {
  CreateJobRequest,
  HealthResponse,
  JobRecord,
  ProbeResponse,
} from "@/lib/types";

export default function HomePage() {
  const [apiBaseUrl, setApiBaseUrl] = useState<string>(getDefaultApiBaseUrl());
  const [settingsOpen, setSettingsOpen] = useState(false);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);

  const [urlInput, setUrlInput] = useState("");
  const [isProbing, setIsProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeData, setProbeData] = useState<ProbeResponse | null>(null);

  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [jobsLoading, setJobsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const sseSubsRef = useRef<Map<string, () => void>>(new Map());

  const ensureJobSubscription = useCallback(
    (baseUrl: string, jobId: string) => {
      if (sseSubsRef.current.has(jobId)) return;
      const unsubscribe = subscribeJobEvents(
        baseUrl,
        jobId,
        (updated) => {
          setJobs((prev) => {
            const exists = prev.some((j) => j.job_id === updated.job_id);
            if (!exists) return [updated, ...prev];
            return prev.map((j) => (j.job_id === updated.job_id ? updated : j));
          });
          if (
            updated.status === "completed" ||
            updated.status === "failed" ||
            updated.status === "cancelled"
          ) {
            const unsub = sseSubsRef.current.get(jobId);
            if (unsub) {
              unsub();
              sseSubsRef.current.delete(jobId);
            }
          }
        },
        () => {
          const unsub = sseSubsRef.current.get(jobId);
          if (unsub) {
            unsub();
            sseSubsRef.current.delete(jobId);
          }
        },
      );
      sseSubsRef.current.set(jobId, unsubscribe);
    },
    [],
  );

  const syncFromWorker = useCallback(
    async (baseUrl: string) => {
      try {
        const [healthRes, jobsRes] = await Promise.all([
          fetchHealth(baseUrl),
          listJobs(baseUrl),
        ]);
        setHealth(healthRes);
        setHealthError(null);
        setJobs(jobsRes);
        for (const job of jobsRes) {
          if (
            job.status !== "completed" &&
            job.status !== "failed" &&
            job.status !== "cancelled"
          ) {
            ensureJobSubscription(baseUrl, job.job_id);
          }
        }
      } catch (err) {
        setHealth(null);
        setHealthError(err instanceof Error ? err.message : "Worker unreachable");
      } finally {
        setApiBaseUrl(baseUrl);
        setJobsLoading(false);
      }
    },
    [ensureJobSubscription],
  );

  useEffect(() => {
    const initialUrl = loadSavedApiBaseUrl();
    const timer = window.setTimeout(() => {
      void syncFromWorker(initialUrl);
    }, 0);

    const subs = sseSubsRef.current;
    return () => {
      window.clearTimeout(timer);
      for (const unsub of subs.values()) unsub();
      subs.clear();
    };
  }, [syncFromWorker]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void fetchHealth(apiBaseUrl)
        .then((res) => {
          setHealth(res);
          setHealthError(null);
        })
        .catch((err) => {
          setHealth(null);
          setHealthError(err instanceof Error ? err.message : "Worker unreachable");
        });
    }, 20000);
    return () => window.clearInterval(timer);
  }, [apiBaseUrl]);

  async function handleProbe(targetUrl: string) {
    setIsProbing(true);
    setProbeError(null);
    setSubmitError(null);
    try {
      const result = await probeMediaUrl(apiBaseUrl, targetUrl, true);
      setProbeData(result);
    } catch (err) {
      setProbeData(null);
      setProbeError(
        err instanceof Error ? err.message : "Failed to inspect media stream.",
      );
    } finally {
      setIsProbing(false);
    }
  }

  async function handleStartTransfer(payload: CreateJobRequest) {
    setIsSubmitting(true);
    setSubmitError(null);
    try {
      const created = await createJob(apiBaseUrl, payload);
      const freshJobs = await listJobs(apiBaseUrl);
      setJobs(freshJobs);
      ensureJobSubscription(apiBaseUrl, created.job_id);
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : "Could not queue transfer job.",
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleCancelJob(jobId: string) {
    try {
      const updated = await cancelJob(apiBaseUrl, jobId);
      setJobs((prev) => prev.map((j) => (j.job_id === jobId ? updated : j)));
    } catch {
      // Ignore transient cancel failure
    }
  }

  async function handleDeleteJob(jobId: string) {
    const unsub = sseSubsRef.current.get(jobId);
    if (unsub) {
      unsub();
      sseSubsRef.current.delete(jobId);
    }
    try {
      await deleteJob(apiBaseUrl, jobId);
      setJobs((prev) => prev.filter((j) => j.job_id !== jobId));
    } catch {
      // Ignore transient delete failure
    }
  }

  function handleSaveWorkerUrl(nextUrl: string) {
    for (const unsub of sseSubsRef.current.values()) unsub();
    sseSubsRef.current.clear();
    const saved = saveApiBaseUrl(nextUrl);
    setApiBaseUrl(saved);
    setJobsLoading(true);
    void syncFromWorker(saved);
  }

  const activeCount = jobs.filter(
    (j) =>
      j.status !== "completed" &&
      j.status !== "failed" &&
      j.status !== "cancelled",
  ).length;

  return (
    <div className="rim-shell">
      <TopBar
        apiBaseUrl={apiBaseUrl}
        health={health}
        healthError={healthError}
        activeCount={activeCount}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <main className="rim-main">
        <div className="container space-y-6">
          {healthError ? (
            <div
              role="alert"
              className="rim-well-sunken flex flex-wrap items-center justify-between gap-3 text-sm"
              style={{ borderColor: "var(--color-error)" }}
            >
              <span>
                Media worker is unreachable at <code className="rim-measure">{apiBaseUrl}</code>. Start local Docker or update the worker endpoint.
              </span>
              <button
                type="button"
                className="rim-btn rim-btn-sm"
                onClick={() => setSettingsOpen(true)}
              >
                Configure worker
              </button>
            </div>
          ) : null}

          <StreamIntake
            url={urlInput}
            onChangeUrl={setUrlInput}
            onProbe={handleProbe}
            isProbing={isProbing}
            errorMessage={probeError}
          />

          <div className="rim-grid-main">
            <StreamWorkbench
              key={probeData?.url ?? "empty"}
              apiBaseUrl={apiBaseUrl}
              probe={probeData}
              isProbing={isProbing}
              isSubmitting={isSubmitting}
              submitError={submitError}
              onStartTransfer={handleStartTransfer}
            />

            <QueueLedger
              apiBaseUrl={apiBaseUrl}
              jobs={jobs}
              isLoading={jobsLoading}
              onCancelJob={handleCancelJob}
              onDeleteJob={handleDeleteJob}
            />
          </div>
        </div>
      </main>

      <footer
        className="py-5 text-xs"
        style={{
          borderTop: "1px solid var(--color-rule)",
          color: "var(--color-muted)",
        }}
      >
        <div className="container flex flex-wrap items-center justify-between gap-3">
          <span>
            Downlodly processes open, non-DRM media streams only. Encrypted or DRM-licensed content is rejected.
          </span>
          <span className="rim-measure">Split architecture: Next.js + FastAPI FFmpeg</span>
        </div>
      </footer>

      <BackendSettingsDialog
        key={`${apiBaseUrl}-${settingsOpen ? "open" : "closed"}`}
        isOpen={settingsOpen}
        currentUrl={apiBaseUrl}
        onClose={() => setSettingsOpen(false)}
        onSaveUrl={handleSaveWorkerUrl}
      />
    </div>
  );
}
