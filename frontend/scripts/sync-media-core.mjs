import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, "..");
const coreDistDir = path.join(
  frontendRoot,
  "node_modules",
  "@ffmpeg",
  "core",
  "dist",
  "esm",
);
const runnerDistDir = path.join(
  frontendRoot,
  "node_modules",
  "@ffmpeg",
  "ffmpeg",
  "dist",
  "esm",
);
const targetDir = path.join(frontendRoot, "public", "media-engine");
const runnerTargetDir = path.join(targetDir, "runner");

function copyIfChanged(srcPath, destPath) {
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Missing media core file: ${srcPath}`);
  }
  const srcStat = fs.statSync(srcPath);
  const destStat = fs.existsSync(destPath) ? fs.statSync(destPath) : null;
  if (
    !destStat ||
    destStat.size !== srcStat.size ||
    srcStat.mtimeMs > destStat.mtimeMs
  ) {
    fs.copyFileSync(srcPath, destPath);
  }
}

if (fs.existsSync(coreDistDir)) {
  fs.mkdirSync(targetDir, { recursive: true });
  copyIfChanged(
    path.join(coreDistDir, "ffmpeg-core.js"),
    path.join(targetDir, "core.js"),
  );
  copyIfChanged(
    path.join(coreDistDir, "ffmpeg-core.wasm"),
    path.join(targetDir, "core.wasm"),
  );
}

if (fs.existsSync(runnerDistDir)) {
  fs.mkdirSync(runnerTargetDir, { recursive: true });
  const runnerFiles = [
    "index.js",
    "classes.js",
    "const.js",
    "errors.js",
    "types.js",
    "utils.js",
    "worker.js",
  ];
  for (const filename of runnerFiles) {
    copyIfChanged(
      path.join(runnerDistDir, filename),
      path.join(runnerTargetDir, filename),
    );
  }
}
