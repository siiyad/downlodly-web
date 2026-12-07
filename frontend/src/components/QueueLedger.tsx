"use client";

import {
  Archive,
  Ban,
  Download,
  FolderOutput,
  Trash2,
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

interface QueueLedgerProps {
  apiBaseUrl: string;
  jobs: JobRecord[];
  isLoading: boolean;
  onCancelJob: (jobId: string) => Promise<void>;
  onDeleteJob: (jobId: string) => Promise<void>;
}

const STAGE_LABEL: Record<JobStage, string> = {
  queued: "Queued",
  probing: "Inspecting",
  downloading: "Downloading",
  converting: "Converting",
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

export function QueueLedger({
  apiBaseUrl,
  jobs,
  isLoading,
  onCancelJob,
  onDeleteJob,
}: QueueLedgerProps) {
  const [fsStatus, setFsStatus] = useState<Record<string, string>>({});
  const canPickFolder = supportsDirectoryPicker();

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

  return (
    <aside className="rim-well" aria-labelledby="ledger-heading">
      <div className="flex items-center justify-between gap-3 mb-4">
        <h2 id="ledger-heading" className="text-lg font-medium">
          Transfer ledger
        </h2>
        <span className="text-xs rim-measure" style={{ color: "var(--color-muted)" }}>
          {jobs.length} job(s)
        </span>
      </div>

      {isLoading ? (
        <div className="space-y-3" role="status" aria-busy="true" aria-label="Loading jobs">
          <div className="rim-skeleton h-20 w-full" />
          <div className="rim-skeleton h-20 w-full" />
        </div>
      ) : jobs.length === 0 ? (
        <div className="rim-rule-top py-6 text-sm" style={{ color: "var(--color-muted)" }}>
          <p className="font-medium mb-1" style={{ color: "var(--color-ink-2)" }}>
            No transfers in the queue
          </p>
          <p>
            Inspect an open stream or playlist on the left to start converting and organizing files.
          </p>
        </div>
      ) : (
        <div className="divide-y" style={{ borderTop: "1px solid var(--color-rule)", borderColor: "var(--color-rule)" }}>
          {jobs.map((job) => {
            const active = isActiveStage(job.status);
            const scale = Math.max(0, Math.min(1, job.percent / 100));
            const fillClass =
              job.status === "completed"
                ? "rim-progress-fill rim-progress-fill--done"
                : job.status === "failed"
                  ? "rim-progress-fill rim-progress-fill--error"
                  : job.status === "converting" || job.status === "tagging"
                    ? "rim-progress-fill rim-progress-fill--secondary"
                    : "rim-progress-fill";

            return (
              <article key={job.job_id} className="py-4 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="text-sm font-medium truncate">{job.title}</h3>
                    <div className="flex flex-wrap items-center gap-3 mt-1 text-xs rim-measure" style={{ color: "var(--color-muted)" }}>
                      <span>{job.container.toUpperCase()}</span>
                      <span>{job.total_items} item(s)</span>
                      <span>{formatUtcTime(job.created_at)}</span>
                    </div>
                  </div>

                  <span
                    className="text-xs px-2 py-0.5 shrink-0"
                    style={{
                      background: "var(--color-paper-3)",
                      border: "1px solid var(--color-rule-2)",
                      color:
                        job.status === "completed"
                          ? "var(--color-success)"
                          : job.status === "failed"
                            ? "var(--color-error)"
                            : active
                              ? "var(--color-accent)"
                              : "var(--color-muted)",
                    }}
                  >
                    {STAGE_LABEL[job.status]}
                  </span>
                </div>

                <div>
                  <div
                    className="rim-progress-track"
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

                  <div className="flex flex-wrap justify-between gap-2 mt-1.5 text-xs rim-measure" style={{ color: "var(--color-muted)" }}>
                    <span>{job.percent.toFixed(1)}%</span>
                    <span>
                      {job.total_bytes
                        ? `${formatBytes(job.downloaded_bytes)} / ${formatBytes(job.total_bytes)}`
                        : job.downloaded_bytes > 0
                          ? formatBytes(job.downloaded_bytes)
                          : "--"}
                    </span>
                    <span>{active ? formatSpeed(job.speed_bps) : job.outputs[0] ? formatBytes(job.outputs[0].size_bytes) : "--"}</span>
                  </div>
                </div>

                {job.error ? (
                  <p role="alert" className="text-xs" style={{ color: "var(--color-error)" }}>
                    {job.error}
                  </p>
                ) : null}

                {job.status === "completed" && job.outputs.length > 0 ? (
                  <div className="space-y-2 pt-1">
                    <div className="flex flex-wrap gap-2">
                      <a
                        href={getDownloadUrl(apiBaseUrl, job.job_id, job.outputs.length > 1)}
                        download
                        className="rim-btn rim-btn-primary rim-btn-sm"
                      >
                        {job.outputs.length > 1 ? (
                          <Archive size={14} aria-hidden="true" />
                        ) : (
                          <Download size={14} aria-hidden="true" />
                        )}
                        <span>
                          {job.outputs.length > 1
                            ? `Save ZIP (${formatBytes(job.zip_size_bytes)})`
                            : `Save ${job.container.toUpperCase()}`}
                        </span>
                      </a>

                      {job.outputs.length === 1 && job.zip_ready ? (
                        <a
                          href={getDownloadUrl(apiBaseUrl, job.job_id, true)}
                          download
                          className="rim-btn rim-btn-sm"
                        >
                          <Archive size={14} aria-hidden="true" />
                          <span>Save folder ZIP</span>
                        </a>
                      ) : null}

                      {canPickFolder ? (
                        <button
                          type="button"
                          className="rim-btn rim-btn-sm"
                          onClick={() => handleSaveToFolder(job)}
                        >
                          <FolderOutput size={14} aria-hidden="true" />
                          <span>Save to local folder</span>
                        </button>
                      ) : null}
                    </div>

                    {fsStatus[job.job_id] ? (
                      <p className="text-xs rim-measure" style={{ color: "var(--color-accent-2)" }}>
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
                          <span className="rim-measure truncate" style={{ color: "var(--color-ink-2)" }}>
                            {out.relative_path}
                          </span>
                          <a
                            href={getSingleFileUrl(apiBaseUrl, job.job_id, out.relative_path)}
                            download={out.filename}
                            className="shrink-0 underline"
                            style={{ color: "var(--color-muted)" }}
                          >
                            {formatBytes(out.size_bytes)}
                          </a>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                <div className="flex items-center justify-between gap-2 pt-1">
                  <details className="text-xs min-w-0 flex-1">
                    <summary className="cursor-pointer" style={{ color: "var(--color-muted)" }}>
                      Step log ({job.logs.length})
                    </summary>
                    <pre
                      className="mt-2 p-2 overflow-x-auto rim-measure text-xs whitespace-pre-wrap"
                      style={{
                        background: "var(--color-paper-3)",
                        border: "1px solid var(--color-rule-2)",
                        color: "var(--color-ink-2)",
                      }}
                    >
                      {job.logs.join("\n")}
                    </pre>
                  </details>

                  <div className="flex items-center gap-2 shrink-0">
                    {active ? (
                      <button
                        type="button"
                        className="rim-btn rim-btn-sm"
                        onClick={() => onCancelJob(job.job_id)}
                        aria-label={`Cancel ${job.title}`}
                      >
                        <Ban size={13} aria-hidden="true" />
                        <span>Cancel</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="rim-btn rim-btn-sm"
                        onClick={() => onDeleteJob(job.job_id)}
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
    </aside>
  );
}
