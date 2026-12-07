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
      .filter((j) => j.status === "completed" || j.status === "failed" || j.status === "cancelled")
      .slice(0, MAX_HISTORY_ITEMS)
      .map((j) => ({
        ...j,
        logs: j.logs.slice(-20),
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

export function mergeJobsWithHistory(
  liveJobs: JobRecord[],
  historyJobs: JobRecord[],
): JobRecord[] {
  const byId = new Map<string, JobRecord>();
  for (const hist of historyJobs) {
    byId.set(hist.job_id, { ...hist, fromLocalHistory: true });
  }
  for (const live of liveJobs) {
    byId.set(live.job_id, { ...live, fromLocalHistory: false });
  }
  return Array.from(byId.values()).sort((a, b) =>
    b.created_at.localeCompare(a.created_at),
  );
}
