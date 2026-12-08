export type LocalImageFormat = "png" | "jpg" | "webp";

export interface LocalImageMeta {
  width: number;
  height: number;
  originalFormat: string;
  previewUrl: string;
}

export interface LocalImageConvertOptions {
  format: LocalImageFormat;
  /** Quality percentage 60..100 (applied for jpg and webp). */
  quality: number;
  /** Optional max width in pixels; never upscales smaller images. */
  maxWidth: number | null;
}

export interface LocalImageConversionResult {
  blob: Blob;
  width: number;
  height: number;
  sizeBytes: number;
  mimeType: string;
  ext: LocalImageFormat;
  filename: string;
}

const MIME_BY_FORMAT: Record<LocalImageFormat, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
};

function detectImageFormatFromFile(file: File): string {
  const mime = file.type.toLowerCase();
  if (mime === "image/png") return "PNG";
  if (mime === "image/jpeg" || mime === "image/jpg") return "JPG";
  if (mime === "image/webp") return "WEBP";
  if (mime === "image/gif") return "GIF";
  if (mime === "image/avif") return "AVIF";
  if (mime === "image/svg+xml") return "SVG";
  if (mime === "image/bmp") return "BMP";
  const ext = file.name.split(".").pop()?.trim().toUpperCase();
  return ext || "IMG";
}

function stripExtension(filename: string): string {
  const idx = filename.lastIndexOf(".");
  if (idx <= 0) return filename || "image";
  return filename.slice(0, idx);
}

function loadHtmlImage(srcUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode this image file."));
    img.src = srcUrl;
  });
}

export async function inspectLocalImage(file: File): Promise<LocalImageMeta> {
  const previewUrl = URL.createObjectURL(file);
  try {
    const img = await loadHtmlImage(previewUrl);
    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      originalFormat: detectImageFormatFromFile(file),
      previewUrl,
    };
  } catch (err) {
    URL.revokeObjectURL(previewUrl);
    throw err;
  }
}

function computeTargetDimensions(
  srcWidth: number,
  srcHeight: number,
  maxWidth: number | null,
): { width: number; height: number } {
  const safeW = Math.max(1, srcWidth);
  const safeH = Math.max(1, srcHeight);
  if (!maxWidth || safeW <= maxWidth) {
    return { width: safeW, height: safeH };
  }
  const ratio = maxWidth / safeW;
  return {
    width: maxWidth,
    height: Math.max(1, Math.round(safeH * ratio)),
  };
}

async function encodeCanvas(
  source: CanvasImageSource,
  width: number,
  height: number,
  mimeType: string,
  qualityNormalized: number,
  fillWhiteBackground: boolean,
): Promise<Blob> {
  if (typeof OffscreenCanvas !== "undefined") {
    const offscreen = new OffscreenCanvas(width, height);
    const ctx = offscreen.getContext("2d");
    if (ctx) {
      if (fillWhiteBackground) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
      }
      ctx.drawImage(source, 0, 0, width, height);
      return await offscreen.convertToBlob({
        type: mimeType,
        quality: qualityNormalized,
      });
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Browser canvas rendering is unavailable.");
  }
  if (fillWhiteBackground) {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(source, 0, 0, width, height);

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Could not encode converted image."));
      },
      mimeType,
      qualityNormalized,
    );
  });
}

export async function convertLocalImage(
  file: File,
  options: LocalImageConvertOptions,
): Promise<LocalImageConversionResult> {
  const mimeType = MIME_BY_FORMAT[options.format];
  const clampedQuality = Math.min(100, Math.max(60, Math.round(options.quality)));
  const qualityNormalized =
    options.format === "png" ? 1 : clampedQuality / 100;
  const fillWhiteBackground = options.format === "jpg";
  const outputFilename = `${stripExtension(file.name)}.${options.format}`;

  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      try {
        const { width, height } = computeTargetDimensions(
          bitmap.width,
          bitmap.height,
          options.maxWidth,
        );
        const blob = await encodeCanvas(
          bitmap,
          width,
          height,
          mimeType,
          qualityNormalized,
          fillWhiteBackground,
        );
        return {
          blob,
          width,
          height,
          sizeBytes: blob.size,
          mimeType,
          ext: options.format,
          filename: outputFilename,
        };
      } finally {
        bitmap.close();
      }
    } catch {
      // Fall through to HTMLImageElement loader (e.g. SVG on some browsers)
    }
  }

  const tempUrl = URL.createObjectURL(file);
  try {
    const img = await loadHtmlImage(tempUrl);
    const { width, height } = computeTargetDimensions(
      img.naturalWidth || img.width,
      img.naturalHeight || img.height,
      options.maxWidth,
    );
    const blob = await encodeCanvas(
      img,
      width,
      height,
      mimeType,
      qualityNormalized,
      fillWhiteBackground,
    );
    return {
      blob,
      width,
      height,
      sizeBytes: blob.size,
      mimeType,
      ext: options.format,
      filename: outputFilename,
    };
  } finally {
    URL.revokeObjectURL(tempUrl);
  }
}
