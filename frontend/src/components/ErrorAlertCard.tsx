"use client";

import { AlertCircle, ShieldAlert, X } from "lucide-react";
import type { StructuredErrorDetail } from "@/lib/types";

interface ErrorAlertCardProps {
  error: StructuredErrorDetail;
  onDismiss: () => void;
}

export function ErrorAlertCard({ error, onDismiss }: ErrorAlertCardProps) {
  const isCloudRestricted = error.code === "CLOUD_HOST_RESTRICTED";

  return (
    <div
      role="alert"
      className={`dl-reveal rounded-xl border px-4 py-4 text-left ${
        isCloudRestricted
          ? "border-warning-border bg-warning-soft"
          : "border-error-border bg-error-soft"
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          {isCloudRestricted ? (
            <ShieldAlert
              size={18}
              aria-hidden="true"
              className="text-warning shrink-0 mt-0.5"
            />
          ) : (
            <AlertCircle
              size={18}
              aria-hidden="true"
              className="text-error shrink-0 mt-0.5"
            />
          )}
          <div className="space-y-1.5 min-w-0">
            <h2 className="text-[15px] font-semibold text-ink">
              {error.title}
            </h2>
            <p className="text-sm text-ink-2 leading-relaxed">
              {error.message}
            </p>
            {error.hint ? (
              <p className="text-[13px] text-muted-strong leading-relaxed pt-0.5">
                {error.hint}
              </p>
            ) : null}
          </div>
        </div>

        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss error"
          className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-muted-strong hover:text-ink hover:bg-surface-hover transition-colors duration-150 shrink-0 cursor-pointer"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
