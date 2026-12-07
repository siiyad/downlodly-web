"use client";

import {
  Archive,
  Ban,
  CheckCircle2,
  Download,
  FolderOutput,
  History,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import { getDownloadUrl, getSingleFileUrl } from "@/lib/api";
import {
  formatBytes,
  formatSpeed,
  formatUtcTime,
} from "@/lib/formatters";
import {
  saveOutputsToLocalDirectory,
  supportsDirectoryPicker,
} from "@/lib/fs-save";
import type { JobRecord, JobStage } from "@/lib/types";

interface DownloadsDockProps {
  apiBaseUrl: string;
  jobs: JobRecord[];
  isLoading: boolean;
  drawerOpen: boolean;
  onCloseDrawer: () => void;
  onCancelJob: (jobId: string) => Promise<void>;
  onDeleteJob: (jobId: string, fromLocalHistory?: boolean) => Promise<void>;
  onClearHistory: () => void;
}

const STAGE_LABEL: Record<JobStage, string> = {
  queued: "Queued",
  probing: "Fetching",
  downloading: "Fetching",
  converting: "FFmpeg Merge",
  tagging: "Tagging",
  packaging: "Packaging",
  completed: "Ready",
  failed: "Failed",
  cancelled: "Cancelled",
};

function isActiveStage(stage: JobStage): boolean {
  return (
    stage === "queued" ||
    stage === "probing" ||
    stage === "downloading" ||
    stage === "converting" ||
    stage === "tagging" ||
    stage === "packaging"
  );
}

function formatEta(seconds: number | null | undefined): string | null {
  if (!seconds || seconds <= 0) return null;
  if (seconds < 60) return `${seconds}s left`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s left`;
}

export function DownloadsDock({
  apiBaseUrl,
  jobs,
  isLoading,
  drawerOpen,
  onCloseDrawer,
  onCancelJob,
  onDeleteJob,
  onClearHistory,
}: DownloadsDockProps) {
  const [fsStatus, setFsStatus] = useState<Record<string, string>>({});
  const canPickFolder = supportsDirectoryPicker();

  const activeJobs = jobs.filter((j) => isActiveStage(j.status));
  const hasFinishedHistory = jobs.some((j) => !isActiveStage(j.status));

  async function handleSaveToFolder(job: JobRecord) {
    try {
      setFsStatus((prev) => ({ ...prev, [job.job_id]: "Selecting folder..." }));
      const savedCount = await saveOutputsToLocalDirectory(
        apiBaseUrl,
        job.job_id,
        job.outputs,
        (idx, total, name) => {
          setFsStatus((prev) => ({
            ...prev,
            [job.job_id]: `Writing ${idx}/${total}: ${name}`,
          }));
        },
      );
      setFsStatus((prev) => ({
        ...prev,
        [job.job_id]: `Saved ${savedCount} file(s) to selected folder.`,
      }));
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        setFsStatus((prev) => {
          const next = { ...prev };
          delete next[job.job_id];
          return next;
        });
        return;
      }
      setFsStatus((prev) => ({
        ...prev,
        [job.job_id]: err instanceof Error ? err.message : "Folder write failed.",
      }));
    }
  }

  function renderDockBody() {
    return (
      <>
        <div className="studio-panel-header flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <Download
              size={18}
              aria-hidden="true"
              style={{ color: "var(--color-accent)" }}
            />
            <h2
              id="downloads-heading"
              className="text-base font-bold truncate"
              style={{ color: "var(--color-ink)" }}
            >
              Downloads & History
            </h2>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span className="studio-chip">
              {activeJobs.length > 0
                ? `${activeJobs.length} active`
                : `${jobs.length} saved`}
            </span>
            {hasFinishedHistory ? (
              <button
                type="button"
                className="studio-btn studio-btn-ghost studio-btn-sm"
                onClick={onClearHistory}
                title="Clear completed history"
              >
                Clear
              </button>
            ) : null}
            {drawerOpen ? (
              <button
                type="button"
                className="studio-icon-btn lg:hidden"
                onClick={onCloseDrawer}
                aria-label="Close downloads drawer"
              >
                <X size={16} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>

        <div className="p-4 space-y-3">
          {isLoading ? (
            <div className="space-y-3" role="status" aria-busy="true" aria-label="Loading transfers">
              <div className="studio-skeleton h-24 w-full" />
              <div className="studio-skeleton h-24 w-full" />
            </div>
          ) : jobs.length === 0 ? (
            <div className="studio-well text-center py-8 space-y-2">
              <History
                size={24}
                aria-hidden="true"
                className="mx-auto"
                style={{ color: "var(--color-muted)" }}
              />
              <p className="text-sm font-medium" style={{ color: "var(--color-ink-2)" }}>
                No downloads yet
              </p>
              <p className="text-xs max-w-[26ch] mx-auto" style={{ color: "var(--color-muted)" }}>
                Active conversions, progress stages, and saved history appear here.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {jobs.map((job) => {
                const active = isActiveStage(job.status);
                const scale = Math.max(0, Math.min(1, job.percent / 100));
                const etaStr = formatEta(job.eta_seconds);
                const fillClass =
                  job.status === "completed"
                    ? "studio-progress-fill studio-progress-fill--done"
                    : job.status === "failed"
                      ? "studio-progress-fill studio-progress-fill--error"
                      : job.status === "converting" ||
                          job.status === "tagging" ||
                          job.status === "packaging"
                        ? "studio-progress-fill studio-progress-fill--converting"
                        : "studio-progress-fill";

                const badgeStyle =
                  job.status === "completed"
                    ? {
                        background: "var(--color-success-soft)",
                        borderColor: "var(--color-success-border)",
                        color: "var(--color-success)",
                      }
                    : job.status === "failed"
                      ? {
                          background: "var(--color-error-soft)",
                          borderColor: "var(--color-error-border)",
                          color: "var(--color-error)",
                        }
                      : job.status === "converting" ||
                          job.status === "tagging" ||
                          job.status === "packaging"
                        ? {
                            background: "var(--color-warning-soft)",
                            borderColor: "var(--color-warning-border)",
                            color: "var(--color-warning)",
                          }
                        : active
                          ? {
                              background: "var(--color-accent-soft)",
                              borderColor: "var(--color-accent)",
                              color: "var(--color-accent-text)",
                            }
                          : {
                              background: "var(--color-paper-3)",
                              borderColor: "var(--color-rule)",
                              color: "var(--color-muted)",
                            };

                const speedLabel = active
                  ? [formatSpeed(job.speed_bps), etaStr].filter(Boolean).join(" / ") ||
                    "Processing..."
                  : job.outputs[0]
                    ? `${formatBytes(job.outputs[0].size_bytes)} ready`
                    : formatUtcTime(job.created_at);

                return (
                  <article
                    key={job.job_id}
                    className="studio-well space-y-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h3
                          className="text-sm font-semibold truncate"
                          style={{ color: "var(--color-ink)" }}
                        >
                          {job.title}
                        </h3>
                        <p
                          className="studio-mono text-xs mt-0.5 truncate"
                          style={{ color: "var(--color-muted)" }}
                        >
                          {speedLabel}
                        </p>
                      </div>

                      <span
                        className="studio-mono text-[11px] font-medium px-2.5 py-0.5 rounded-full border shrink-0"
                        style={badgeStyle}
                      >
                        {STAGE_LABEL[job.status]}
                      </span>
                    </div>

                    <div className="space-y-1.5">
                      <div
                        className="studio-progress-track"
                        role="progressbar"
                        aria-valuenow={Math.round(job.percent)}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={`${job.title} progress`}
                      >
                        <div
                          className={fillClass}
                          style={{ transform: `scaleX(${scale})` }}
                        />
                      </div>

                      <div
                        className="flex items-center justify-between gap-2 studio-mono text-[11px]"
                        style={{ color: "var(--color-muted)" }}
                      >
                        <span>
                          {job.percent.toFixed(0)}%
                          {job.total_bytes
                            ? ` (${formatBytes(job.downloaded_bytes)} / ${formatBytes(job.total_bytes)})`
                            : job.downloaded_bytes > 0
                              ? ` (${formatBytes(job.downloaded_bytes)})`
                              : ""}
                        </span>
                        <span>{job.container.toUpperCase()}</span>
                      </div>
                    </div>

                    {job.error ? (
                      <div
                        role="alert"
                        className="rounded-lg p-2.5 text-xs space-y-0.5"
                        style={{
                          background: "var(--color-error-soft)",
                          border: "1px solid var(--color-error-border)",
                          color: "var(--color-ink-2)",
                        }}
                      >
                        {job.error_detail?.title ? (
                          <p className="font-semibold" style={{ color: "var(--color-error)" }}>
                            {job.error_detail.title}
                          </p>
                        ) : null}
                        <p>{job.error_detail?.message || job.error}</p>
                      </div>
                    ) : null}

                    {job.status === "completed" && job.outputs.length > 0 && !job.fromLocalHistory ? (
                      <div className="space-y-2 pt-1">
                        <div className="flex flex-wrap gap-2">
                          <a
                            href={getDownloadUrl(apiBaseUrl, job.job_id, job.outputs.length > 1)}
                            download
                            className="studio-btn studio-btn-primary studio-btn-sm flex-1"
                          >
                            {job.outputs.length > 1 ? (
                              <Archive size={14} aria-hidden="true" />
                            ) : (
                              <Download size={14} aria-hidden="true" />
                            )}
                            <span>
                              {job.outputs.length > 1
                                ? `Download ZIP (${formatBytes(job.zip_size_bytes)})`
                                : `Download ${job.container.toUpperCase()}`}
                            </span>
                          </a>

                          {job.outputs.length === 1 && job.zip_ready ? (
                            <a
                              href={getDownloadUrl(apiBaseUrl, job.job_id, true)}
                              download
                              className="studio-btn studio-btn-sm"
                            >
                              <Archive size={14} aria-hidden="true" />
                              <span>Save ZIP</span>
                            </a>
                          ) : null}

                          {canPickFolder ? (
                            <button
                              type="button"
                              className="studio-btn studio-btn-sm"
                              onClick={() => handleSaveToFolder(job)}
                            >
                              <FolderOutput size={14} aria-hidden="true" />
                              <span>Save Folder</span>
                            </button>
                          ) : null}
                        </div>

                        {fsStatus[job.job_id] ? (
                          <p className="studio-mono text-xs" style={{ color: "var(--color-success)" }}>
                            {fsStatus[job.job_id]}
                          </p>
                        ) : null}

                        <ul className="space-y-1 text-xs">
                          {job.outputs.map((out) => (
                            <li
                              key={out.relative_path}
                              className="flex items-center justify-between gap-2 py-1"
                              style={{ borderTop: "1px solid var(--color-rule-2)" }}
                            >
                              <span
                                className="studio-mono truncate"
                                style={{ color: "var(--color-ink-2)" }}
                              >
                                {out.relative_path}
                              </span>
                              <a
                                href={getSingleFileUrl(apiBaseUrl, job.job_id, out.relative_path)}
                                download={out.filename}
                                className="shrink-0 underline studio-mono"
                                style={{ color: "var(--color-muted)" }}
                              >
                                {formatBytes(out.size_bytes)}
                              </a>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : job.status === "completed" && job.fromLocalHistory ? (
                      <div
                        className="flex items-center gap-1.5 text-xs"
                        style={{ color: "var(--color-muted)" }}
                      >
                        <CheckCircle2 size={14} style={{ color: "var(--color-success)" }} aria-hidden="true" />
                        <span>Completed in previous session (expired from cloud cache)</span>
                      </div>
                    ) : null}

                    <div className="flex items-center justify-between gap-2 pt-1">
                      <details className="text-xs min-w-0 flex-1">
                        <summary className="cursor-pointer" style={{ color: "var(--color-muted)" }}>
                          Activity log ({job.logs.length})
                        </summary>
                        <pre
                          className="mt-2 p-2.5 rounded-lg overflow-x-auto studio-mono text-[11px] whitespace-pre-wrap"
                          style={{
                            background: "var(--color-paper-2)",
                            border: "1px solid var(--color-rule-2)",
                            color: "var(--color-ink-2)",
                          }}
                        >
                          {job.logs.join("\n")}
                        </pre>
                      </details>

                      <div className="shrink-0">
                        {active ? (
                          <button
                            type="button"
                            className="studio-btn studio-btn-sm"
                            onClick={() => onCancelJob(job.job_id)}
                            aria-label={`Cancel ${job.title}`}
                          >
                            <Ban size={13} aria-hidden="true" />
                            <span>Cancel</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="studio-btn studio-btn-ghost studio-btn-sm"
                            onClick={() => onDeleteJob(job.job_id, job.fromLocalHistory)}
                            aria-label={`Remove ${job.title}`}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                            <span>Remove</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </>
    );
  }

  return (
    <>
      <aside
        id="downloads-dock"
        className="studio-panel overflow-hidden"
        aria-labelledby="downloads-heading"
      >
        {renderDockBody()}
      </aside>

      {drawerOpen ? (
        <div
          className="fixed inset-0 z-50 lg:hidden flex justify-end"
          style={{
            background: "color-mix(in oklab, var(--color-well) 72%, transparent)",
            backdropFilter: "blur(4px)",
          }}
          onClick={onCloseDrawer}
        >
          <aside
            className="w-full max-w-md h-full overflow-y-auto studio-panel rounded-none"
            onClick={(e) => e.stopPropagation()}
            aria-label="Downloads drawer"
          >
            {renderDockBody()}
          </aside>
        </div>
      ) : null}
    </>
  );
}
