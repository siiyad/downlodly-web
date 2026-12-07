import { getSingleFileUrl } from "./api";
import type { OutputFileInfo } from "./types";

interface FileSystemWritable {
  write: (data: Blob) => Promise<void>;
  close: () => Promise<void>;
}

interface FileSystemFileHandleLike {
  createWritable: () => Promise<FileSystemWritable>;
}

interface FileSystemDirectoryHandleLike {
  getDirectoryHandle: (
    name: string,
    options?: { create?: boolean },
  ) => Promise<FileSystemDirectoryHandleLike>;
  getFileHandle: (
    name: string,
    options?: { create?: boolean },
  ) => Promise<FileSystemFileHandleLike>;
}

export function supportsDirectoryPicker(): boolean {
  return typeof window !== "undefined" && "showDirectoryPicker" in window;
}

export async function saveOutputsToLocalDirectory(
  baseUrl: string,
  jobId: string,
  outputs: OutputFileInfo[],
  onFileProgress?: (index: number, total: number, filename: string) => void,
): Promise<number> {
  const picker = (
    window as unknown as {
      showDirectoryPicker?: (opts?: { mode?: string }) => Promise<FileSystemDirectoryHandleLike>;
    }
  ).showDirectoryPicker;

  if (!picker) {
    throw new Error("Folder picker is not supported in this browser.");
  }

  const rootDir = await picker({ mode: "readwrite" });
  let saved = 0;

  for (let i = 0; i < outputs.length; i += 1) {
    const fileInfo = outputs[i];
    if (onFileProgress) {
      onFileProgress(i + 1, outputs.length, fileInfo.relative_path);
    }
    const segments = fileInfo.relative_path.split("/").filter(Boolean);
    const filename = segments.pop() || fileInfo.filename;

    let currentDir = rootDir;
    for (const folder of segments) {
      currentDir = await currentDir.getDirectoryHandle(folder, { create: true });
    }

    const res = await fetch(getSingleFileUrl(baseUrl, jobId, fileInfo.relative_path));
    if (!res.ok) {
      throw new Error(`Failed to fetch ${fileInfo.relative_path} (${res.status}).`);
    }
    const blob = await res.blob();
    const fileHandle = await currentDir.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
    saved += 1;
  }

  return saved;
}
