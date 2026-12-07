import type { JobRecord } from "./types";

const HISTORY_KEY = "downlodly.history.v1";
const MAX_HISTORY_ITEMS = 25;

export function loadLocalHistory(): JobRecord[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, MAX_HISTORY_ITEMS).map((item) => ({
      ...(item as JobRecord),
      fromLocalHistory: true,
    }));
  } catch {
    return [];
  }
}

export function persistLocalHistory(jobs: JobRecord[]): void {
  if (typeof window === "undefined") return;
  try {
    const finished = jobs
      .filter(
        (j) =>
          j.status === "completed" ||
          j.status === "failed" ||
          j.status === "cancelled",
      )
      .slice(0, MAX_HISTORY_ITEMS)
      .map((j) => ({
        ...j,
        fromLocalHistory: true,
      }));
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(finished));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearLocalHistory(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(HISTORY_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function upsertLocalHistory(job: JobRecord): JobRecord[] {
  const existing = loadLocalHistory().filter((item) => item.job_id !== job.job_id);
  const next = [{ ...job, fromLocalHistory: true }, ...existing].slice(
    0,
    MAX_HISTORY_ITEMS,
  );
  persistLocalHistory(next);
  return next;
}

export function removeFromLocalHistory(jobId: string): JobRecord[] {
  const next = loadLocalHistory().filter((item) => item.job_id !== jobId);
  persistLocalHistory(next);
  return next;
}

export function isHistoryFileAvailable(job: JobRecord): boolean {
  if (job.consumed) return false;
  if (job.status !== "completed" || !job.outputs || job.outputs.length === 0) {
    return false;
  }
  const expiresMs = Date.parse(job.expires_at);
  return Number.isFinite(expiresMs) && expiresMs > Date.now();
}
