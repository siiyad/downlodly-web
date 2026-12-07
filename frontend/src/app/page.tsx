"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { DownloadsDock } from "@/components/DownloadsDock";
import { SettingsModal } from "@/components/SettingsModal";
import { StreamIntake } from "@/components/StreamIntake";
import { StreamWorkbench } from "@/components/StreamWorkbench";
import { TopBar } from "@/components/TopBar";
import {
  ApiClientError,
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
import {
  clearLocalHistory,
  loadLocalHistory,
  mergeJobsWithHistory,
  persistLocalHistory,
} from "@/lib/history";
import type {
  CreateJobRequest,
  HealthResponse,
  JobRecord,
  ProbeResponse,
  StructuredErrorDetail,
  ThemeMode,
} from "@/lib/types";

export default function HomePage() {
  const [apiBaseUrl, setApiBaseUrl] = useState<string>(getDefaultApiBaseUrl());
  const [theme, setTheme] = useState<ThemeMode>("dark");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [downloadsDrawerOpen, setDownloadsDrawerOpen] = useState(false);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthState, setHealthState] = useState<"ready" | "waking" | "offline">("waking");
  const [sessionCookies, setSessionCookies] = useState<string>("");

  const [urlInput, setUrlInput] = useState("");
  const [isProbing, setIsProbing] = useState(false);
  const [probeError, setProbeError] = useState<StructuredErrorDetail | null>(null);
  const [probeData, setProbeData] = useState<ProbeResponse | null>(null);

  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [jobsLoading, setJobsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const sseSubsRef = useRef<Map<string, () => void>>(new Map());
  const localHistoryRef = useRef<JobRecord[]>([]);

  const updateAndPersistJobs = useCallback((updater: (prev: JobRecord[]) => JobRecord[]) => {
    setJobs((prev) => {
      const next = updater(prev);
      persistLocalHistory(next);
      localHistoryRef.current = loadLocalHistory();
      return next;
    });
  }, []);

  const ensureJobSubscription = useCallback(
    (baseUrl: string, jobId: string) => {
      if (sseSubsRef.current.has(jobId)) return;
      const unsubscribe = subscribeJobEvents(
        baseUrl,
        jobId,
        (updated) => {
          updateAndPersistJobs((prev) => {
            const exists = prev.some((j) => j.job_id === updated.job_id);
            if (!exists) return [{ ...updated, fromLocalHistory: false }, ...prev];
            return prev.map((j) =>
              j.job_id === updated.job_id
                ? { ...updated, fromLocalHistory: false }
                : j,
            );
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
    [updateAndPersistJobs],
  );

  const syncFromWorker = useCallback(
    async (baseUrl: string) => {
      try {
        const [healthRes, jobsRes] = await Promise.all([
          fetchHealth(baseUrl),
          listJobs(baseUrl),
        ]);
        setHealth(healthRes);
        setHealthState("ready");
        const merged = mergeJobsWithHistory(jobsRes, localHistoryRef.current);
        setJobs(merged);
        persistLocalHistory(merged);
        for (const job of jobsRes) {
          if (
            job.status !== "completed" &&
            job.status !== "failed" &&
            job.status !== "cancelled"
          ) {
            ensureJobSubscription(baseUrl, job.job_id);
          }
        }
      } catch {
        setHealth(null);
        setHealthState("offline");
        setJobs(localHistoryRef.current);
      } finally {
        setApiBaseUrl(baseUrl);
        setJobsLoading(false);
      }
    },
    [ensureJobSubscription],
  );

  useEffect(() => {
    const initialTheme =
      document.documentElement.dataset.theme === "light" ? "light" : "dark";
    const initialHistory = loadLocalHistory();
    localHistoryRef.current = initialHistory;
    const initialUrl = loadSavedApiBaseUrl();

    const timer = window.setTimeout(() => {
      setTheme(initialTheme);
      if (initialHistory.length > 0) {
        setJobs(initialHistory);
      }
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
          setHealthState("ready");
        })
        .catch(() => {
          setHealth(null);
          setHealthState("offline");
        });
    }, 20000);
    return () => window.clearInterval(timer);
  }, [apiBaseUrl]);

  function handleToggleTheme() {
    const next: ThemeMode = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    document.documentElement.style.colorScheme = next;
    try {
      window.localStorage.setItem("downlodly.theme", next);
    } catch {
      // Ignore storage write errors
    }
  }

  async function handleProbe(targetUrl: string, overrideCookies?: string) {
    setIsProbing(true);
    setProbeError(null);
    setSubmitError(null);
    const activeCookies = overrideCookies !== undefined ? overrideCookies : sessionCookies;
    try {
      const result = await probeMediaUrl(apiBaseUrl, targetUrl, true, activeCookies);
      setProbeData(result);
    } catch (err) {
      setProbeData(null);
      if (err instanceof ApiClientError) {
        setProbeError(err.toStructured());
      } else {
        setProbeError({
          code: "NETWORK_UNREACHABLE",
          title: "Media engine did not respond",
          message:
            err instanceof Error
              ? err.message
              : "Could not reach the configured media engine.",
          hint: "If the cloud engine is waking from idle, wait a few seconds or switch to a local worker in Settings.",
          can_retry_locally: true,
        });
      }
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
      const merged = mergeJobsWithHistory(freshJobs, localHistoryRef.current);
      setJobs(merged);
      persistLocalHistory(merged);
      ensureJobSubscription(apiBaseUrl, created.job_id);
      if (window.innerWidth < 1024) {
        setDownloadsDrawerOpen(true);
      }
    } catch (err) {
      if (err instanceof ApiClientError) {
        setSubmitError(`${err.title}: ${err.message}`);
      } else {
        setSubmitError(
          err instanceof Error ? err.message : "Could not queue transfer job.",
        );
      }
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleCancelJob(jobId: string) {
    try {
      const updated = await cancelJob(apiBaseUrl, jobId);
      updateAndPersistJobs((prev) =>
        prev.map((j) => (j.job_id === jobId ? updated : j)),
      );
    } catch {
      // Ignore transient cancel failure
    }
  }

  async function handleDeleteJob(jobId: string, fromLocalHistory?: boolean) {
    const unsub = sseSubsRef.current.get(jobId);
    if (unsub) {
      unsub();
      sseSubsRef.current.delete(jobId);
    }
    if (!fromLocalHistory) {
      try {
        await deleteJob(apiBaseUrl, jobId);
      } catch {
        // Ignore if job already expired on backend
      }
    }
    updateAndPersistJobs((prev) => prev.filter((j) => j.job_id !== jobId));
  }

  function handleClearHistory() {
    clearLocalHistory();
    localHistoryRef.current = [];
    setJobs((prev) =>
      prev.filter(
        (j) =>
          j.status !== "completed" &&
          j.status !== "failed" &&
          j.status !== "cancelled",
      ),
    );
  }

  function handleSaveWorkerUrl(nextUrl: string) {
    for (const unsub of sseSubsRef.current.values()) unsub();
    sseSubsRef.current.clear();
    const saved = saveApiBaseUrl(nextUrl);
    setApiBaseUrl(saved);
    setHealthState("waking");
    setJobsLoading(true);
    void syncFromWorker(saved);
  }

  function handleOpenDownloads() {
    if (window.innerWidth < 1024) {
      setDownloadsDrawerOpen(true);
    } else {
      document.getElementById("downloads-dock")?.scrollIntoView({ behavior: "smooth" });
    }
  }

  const activeCount = jobs.filter(
    (j) =>
      j.status !== "completed" &&
      j.status !== "failed" &&
      j.status !== "cancelled",
  ).length;

  return (
    <div className="studio-shell">
      <TopBar
        engineState={healthState}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        activeCount={activeCount}
        totalCount={jobs.length}
        onOpenDownloads={handleOpenDownloads}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <main className="studio-main">
        <div className="container space-y-6">
          <StreamIntake
            url={urlInput}
            onChangeUrl={setUrlInput}
            onProbe={handleProbe}
            isProbing={isProbing}
            error={probeError}
            onClearError={() => setProbeError(null)}
            hasSessionCookies={Boolean(sessionCookies.trim())}
            onSaveCookiesAndRetry={(cookiesText, targetUrl) => {
              setSessionCookies(cookiesText);
              void handleProbe(targetUrl, cookiesText);
            }}
            onOpenSettings={() => setSettingsOpen(true)}
          />

          <div className="studio-workspace-grid">
            <StreamWorkbench
              key={probeData?.url ?? "empty"}
              apiBaseUrl={apiBaseUrl}
              probe={probeData}
              isProbing={isProbing}
              isSubmitting={isSubmitting}
              submitError={submitError}
              sessionCookies={sessionCookies}
              onStartTransfer={handleStartTransfer}
            />

            <DownloadsDock
              apiBaseUrl={apiBaseUrl}
              jobs={jobs}
              isLoading={jobsLoading}
              drawerOpen={downloadsDrawerOpen}
              onCloseDrawer={() => setDownloadsDrawerOpen(false)}
              onCancelJob={handleCancelJob}
              onDeleteJob={handleDeleteJob}
              onClearHistory={handleClearHistory}
            />
          </div>
        </div>
      </main>

      <footer
        className="py-5 text-xs mt-auto"
        style={{
          borderTop: "1px solid var(--color-rule)",
          color: "var(--color-muted)",
        }}
      >
        <div className="container flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-semibold" style={{ color: "var(--color-ink)" }}>
              Downlodly
            </span>
            <span>Open, non-DRM media streams only.</span>
          </div>
          <a
            href="https://github.com/siiyad/downlodly-web"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 hover:underline"
            style={{ color: "var(--color-ink-2)" }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M12 1.5C6.2 1.5 1.5 6.2 1.5 12c0 4.65 3.01 8.58 7.19 9.97.52.1.71-.23.71-.5 0-.25-.01-1.08-.01-1.95-2.93.64-3.54-1.24-3.54-1.24-.48-1.21-1.17-1.53-1.17-1.53-.95-.65.07-.64.07-.64 1.06.07 1.61 1.08 1.61 1.08.94 1.61 2.46 1.15 3.06.88.09-.68.37-1.15.67-1.41-2.34-.27-4.8-1.17-4.8-5.21 0-1.15.41-2.09 1.09-2.83-.11-.27-.47-1.35.1-2.81 0 0 .89-.28 2.9 1.08a10.1 10.1 0 0 1 5.28 0c2.01-1.36 2.9-1.08 2.9-1.08.57 1.46.21 2.54.1 2.81.68.74 1.09 1.68 1.09 2.83 0 4.05-2.47 4.94-4.82 5.2.38.33.72.97.72 1.96 0 1.42-.01 2.56-.01 2.91 0 .28.19.61.72.5A10.5 10.5 0 0 0 22.5 12c0-5.8-4.7-10.5-10.5-10.5Z" />
            </svg>
            <span>GitHub</span>
          </a>
        </div>
      </footer>

      <SettingsModal
        key={`${apiBaseUrl}-${settingsOpen ? "open" : "closed"}`}
        isOpen={settingsOpen}
        currentUrl={apiBaseUrl}
        health={health}
        sessionCookies={sessionCookies}
        onClose={() => setSettingsOpen(false)}
        onSaveUrl={handleSaveWorkerUrl}
        onUpdateCookies={setSessionCookies}
      />
    </div>
  );
}
