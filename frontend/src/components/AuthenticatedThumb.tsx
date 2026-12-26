"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { getThumbnailProxyUrl } from "@/lib/api";
import { getHelperAuthHeaders, isHelperMode } from "@/lib/helper-config";

interface AuthenticatedThumbProps {
  src: string;
  alt: string;
  className?: string;
  fallback: ReactNode;
  onError?: () => void;
}

export function AuthenticatedThumb({
  src,
  alt,
  className,
  fallback,
  onError,
}: AuthenticatedThumbProps) {
  const helperMode = isHelperMode();
  const onErrorRef = useRef(onError);
  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  const [proxyFailedSrc, setProxyFailedSrc] = useState<string | null>(null);
  const [blobState, setBlobState] = useState<{
    forSrc: string;
    objectUrl: string | null;
    failed: boolean;
  }>({
    forSrc: "",
    objectUrl: null,
    failed: false,
  });

  useEffect(() => {
    if (!helperMode || !src) return;
    let active = true;
    let createdObjectUrl: string | null = null;
    const controller = new AbortController();

    const loadThumbnail = async () => {
      try {
        const res = await fetch(getThumbnailProxyUrl(src), {
          method: "GET",
          headers: getHelperAuthHeaders(),
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`Thumbnail HTTP ${res.status}`);
        }
        const contentType = (res.headers.get("content-type") || "").toLowerCase();
        if (!contentType.startsWith("image/")) {
          throw new Error("Thumbnail response is not an image");
        }
        const blob = await res.blob();
        if (!active || controller.signal.aborted) {
          return;
        }
        createdObjectUrl = URL.createObjectURL(blob);
        setBlobState({
          forSrc: src,
          objectUrl: createdObjectUrl,
          failed: false,
        });
      } catch {
        if (!active || controller.signal.aborted) return;
        setBlobState({
          forSrc: src,
          objectUrl: null,
          failed: true,
        });
        onErrorRef.current?.();
      }
    };

    void loadThumbnail();

    return () => {
      active = false;
      controller.abort();
      if (createdObjectUrl) {
        URL.revokeObjectURL(createdObjectUrl);
        createdObjectUrl = null;
      }
    };
  }, [helperMode, src]);

  if (!src) {
    return <>{fallback}</>;
  }

  if (!helperMode) {
    if (proxyFailedSrc === src) {
      return <>{fallback}</>;
    }
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={getThumbnailProxyUrl(src)}
        alt={alt}
        className={className}
        onError={() => {
          setProxyFailedSrc(src);
          onError?.();
        }}
      />
    );
  }

  if (blobState.forSrc !== src || blobState.failed || !blobState.objectUrl) {
    return <>{fallback}</>;
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={blobState.objectUrl} alt={alt} className={className} />
  );
}
