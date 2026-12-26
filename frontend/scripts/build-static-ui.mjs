/**
 * Build a static export of the frontend for `downlodly-helper start --serve-ui`.
 *
 * Next.js `output: "export"` cannot run while dynamic route handlers exist under
 * `src/app/api/**`. Because proxy mode and Docker Compose keep `src/app/api/**`
 * intact, this script temporarily moves `src/app/api` outside `src/app` during
 * the export build and always restores it (including on errors or SIGINT/SIGTERM).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, "..");
const apiDir = path.join(frontendRoot, "src", "app", "api");
const stashDir = path.join(frontendRoot, ".static-export-api-stash");

let stashed = false;

function restoreApiDir() {
  if (!stashed) return;
  if (fs.existsSync(stashDir) && !fs.existsSync(apiDir)) {
    fs.renameSync(stashDir, apiDir);
    stashed = false;
  }
}

process.on("exit", restoreApiDir);
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    restoreApiDir();
    process.exit(130);
  });
}

if (fs.existsSync(stashDir)) {
  console.error(
    `Error: found leftover stash directory at ${stashDir}. Restore or remove it before running build:static.`,
  );
  process.exit(1);
}

let exitCode = 1;
try {
  if (fs.existsSync(apiDir)) {
    fs.renameSync(apiDir, stashDir);
    stashed = true;
  }

  const nextBin = path.join(
    frontendRoot,
    "node_modules",
    "next",
    "dist",
    "bin",
    "next",
  );
  const res = spawnSync(process.execPath, [nextBin, "build"], {
    cwd: frontendRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      NEXT_PUBLIC_API_MODE: "helper",
      NEXT_STATIC_EXPORT: "1",
    },
  });
  exitCode = res.status ?? 1;
} finally {
  restoreApiDir();
}

process.exit(exitCode);
