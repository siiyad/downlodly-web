import type {
  HelperConnectionState,
  HelperHealthResponse,
  HelperInfoResponse,
} from "./types";

export type ApiMode = "helper" | "proxy";

export const DEFAULT_HELPER_PORT = 17860;
export const MIN_HELPER_PORT = 1024;
export const MAX_HELPER_PORT = 65535;
export const REQUIRED_PROTOCOL_VERSION = 1;
export const MAX_COOKIES_TXT_BYTES = 524288;

export const DESKTOP_RELEASES_URL =
  "https://github.com/siiyad/downlodly-web/releases/latest";
export const DESKTOP_DOWNLOAD_BASE_URL =
  "https://github.com/siiyad/downlodly-web/releases/latest/download";
export const DESKTOP_DEEP_LINK_URL = "downlodly://start";
export const DESKTOP_PROMO_DISMISSED_KEY = "downlodly.desktopPromoDismissedAt";
export const DESKTOP_PROMO_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

export type DesktopOS = "windows" | "macos" | "linux" | "unknown";
export type DesktopPlatformId =
  | "windows-x64"
  | "macos-arm64"
  | "macos-x64"
  | "linux-x64";

export interface DesktopDownloadOption {
  id: DesktopPlatformId;
  os: Exclude<DesktopOS, "unknown">;
  label: string;
  shortLabel: string;
  filename: string;
  url: string;
  postClickNote: string;
}

// Keep exact `desktop-v1.0.0` asset names until `desktop-v1.0.1` publishes the
// stable unversioned copies configured in `.github/workflows/release-desktop.yml`
// (`Downlodly-Windows-x64-Setup.exe`, `Downlodly-macOS-Apple-Silicon.dmg`,
// `Downlodly-macOS-Intel.dmg`, `Downlodly-Linux-x64.AppImage`).
export const DESKTOP_DOWNLOAD_OPTIONS: readonly DesktopDownloadOption[] = [
  {
    id: "windows-x64",
    os: "windows",
    label: "Download for Windows",
    shortLabel: "Windows",
    filename: "Downlodly_1.0.0_x64-setup.exe",
    url: `${DESKTOP_DOWNLOAD_BASE_URL}/Downlodly_1.0.0_x64-setup.exe`,
    postClickNote:
      "Opening Downlodly... If Windows asks, click More info → Run anyway.",
  },
  {
    id: "macos-arm64",
    os: "macos",
    label: "Download for macOS",
    shortLabel: "Mac (Apple Silicon)",
    filename: "Downlodly_1.0.0_aarch64.dmg",
    url: `${DESKTOP_DOWNLOAD_BASE_URL}/Downlodly_1.0.0_aarch64.dmg`,
    postClickNote:
      "Opening Downlodly... Open the downloaded file and drag Downlodly into Applications.",
  },
  {
    id: "macos-x64",
    os: "macos",
    label: "Download for macOS",
    shortLabel: "Mac (Intel)",
    filename: "Downlodly_1.0.0_x64.dmg",
    url: `${DESKTOP_DOWNLOAD_BASE_URL}/Downlodly_1.0.0_x64.dmg`,
    postClickNote:
      "Opening Downlodly... Open the downloaded file and drag Downlodly into Applications.",
  },
  {
    id: "linux-x64",
    os: "linux",
    label: "Download for Linux",
    shortLabel: "Linux",
    filename: "Downlodly_1.0.0_amd64.AppImage",
    url: `${DESKTOP_DOWNLOAD_BASE_URL}/Downlodly_1.0.0_amd64.AppImage`,
    postClickNote:
      "Opening Downlodly... Allow executing the AppImage as a program to launch it.",
  },
] as const;

type NavigatorWithUAData = Navigator & {
  userAgentData?: {
    platform?: string;
    architecture?: string;
    getHighEntropyValues?: (
      hints: string[],
    ) => Promise<{ architecture?: string; platform?: string }>;
  };
};

export function detectDesktopOS(): DesktopOS {
  if (typeof navigator === "undefined") return "unknown";
  const uaData = (navigator as NavigatorWithUAData).userAgentData;
  const source = `${uaData?.platform ?? ""} ${navigator.platform ?? ""} ${
    navigator.userAgent ?? ""
  }`.toLowerCase();
  const isIos =
    source.includes("iphone") ||
    source.includes("ipad") ||
    source.includes("ipod") ||
    (source.includes("mac") && navigator.maxTouchPoints > 1);
  if (isIos) return "unknown";
  if (source.includes("win")) return "windows";
  if (source.includes("mac") || source.includes("darwin")) return "macos";
  if (source.includes("linux") && !source.includes("android")) return "linux";
  return "unknown";
}

function detectMacArchFromWebGL(): "arm64" | "x64" | null {
  if (typeof document === "undefined") return null;
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2") ||
      canvas.getContext("webgl") ||
      canvas.getContext("experimental-webgl");
    if (
      !gl ||
      typeof (gl as WebGLRenderingContext).getParameter !== "function"
    ) {
      return null;
    }
    const webgl = gl as WebGLRenderingContext;
    const ext = webgl.getExtension("WEBGL_debug_renderer_info");
    const renderer = String(
      ext
        ? webgl.getParameter(ext.UNMASKED_RENDERER_WEBGL)
        : webgl.getParameter(webgl.RENDERER),
    ).toLowerCase();
    webgl.getExtension("WEBGL_lose_context")?.loseContext();
    if (!renderer) return null;
    if (/apple\s+m\d|apple\s+gpu/.test(renderer)) return "arm64";
    if (/intel|radeon|amd|nvidia/.test(renderer)) return "x64";
    return null;
  } catch {
    return null;
  }
}

export function detectDesktopPlatform(): DesktopPlatformId | null {
  const os = detectDesktopOS();
  if (os === "windows") return "windows-x64";
  if (os === "linux") return "linux-x64";
  if (os !== "macos") return null;

  if (typeof navigator !== "undefined") {
    const uaDataArch = (
      (navigator as NavigatorWithUAData).userAgentData?.architecture ?? ""
    ).toLowerCase();
    if (uaDataArch.startsWith("arm")) return "macos-arm64";
    if (uaDataArch.startsWith("x86")) return "macos-x64";
  }

  // Safari and Chrome freeze "Intel Mac OS X" in userAgent on Apple Silicon Macs,
  // so use WebGL renderer info synchronously when available.
  const webglArch = detectMacArchFromWebGL();
  if (webglArch === "x64") return "macos-x64";
  return "macos-arm64";
}

export async function refineDesktopPlatform(): Promise<DesktopPlatformId | null> {
  const initial = detectDesktopPlatform();
  if (initial !== "macos-arm64" && initial !== "macos-x64") {
    return initial;
  }
  if (typeof navigator === "undefined") return initial;
  const uaData = (navigator as NavigatorWithUAData).userAgentData;
  if (!uaData?.getHighEntropyValues) return initial;
  try {
    const values = await uaData.getHighEntropyValues(["architecture"]);
    const arch = (values.architecture ?? "").toLowerCase();
    if (arch.startsWith("arm")) return "macos-arm64";
    if (arch.startsWith("x86")) return "macos-x64";
  } catch {
    // Ignore unsupported or denied high-entropy hints
  }
  return initial;
}

export function getDesktopDownloadOption(
  platform: DesktopPlatformId | null,
): DesktopDownloadOption | null {
  if (!platform) return null;
  return (
    DESKTOP_DOWNLOAD_OPTIONS.find((option) => option.id === platform) ?? null
  );
}

export function getDesktopDownloadLabel(os: DesktopOS = detectDesktopOS()): string {
  if (os === "windows") return "Download for Windows";
  if (os === "macos") return "Download for macOS";
  if (os === "linux") return "Download for Linux";
  return "Download Desktop App";
}

export function isDesktopPromoDismissed(nowMs = Date.now()): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(DESKTOP_PROMO_DISMISSED_KEY);
    if (!raw) return false;
    const timestamp = Number(raw);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return false;
    return nowMs - timestamp < DESKTOP_PROMO_COOLDOWN_MS;
  } catch {
    return false;
  }
}

export function dismissDesktopPromo(nowMs = Date.now()): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(DESKTOP_PROMO_DISMISSED_KEY, String(nowMs));
  } catch {
    // Ignore storage errors (e.g., restricted private mode)
  }
}

export function shouldShowDesktopPromo(): boolean {
  if (!isHelperMode() || typeof window === "undefined") return false;
  if (isSameOriginHelperLocation(window.location)) return false;
  if (window.location.hash.includes("helper_token=")) return false;
  if (loadHelperPairing()) return false;
  if (isDesktopPromoDismissed()) return false;
  return true;
}

const HELPER_STORAGE_KEY = "downlodly.helper.v1";
const HELPER_TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;
const STRICT_DIGITS_RE = /^\d+$/;

export interface HelperPairingConfig {
  token: string;
  port: number;
}

export interface PairingFragmentResult {
  found: boolean;
  saved: boolean;
  config: HelperPairingConfig | null;
  error: string | null;
}

export interface LocationLike {
  protocol: string;
  hostname: string;
  port: string;
  origin: string;
  pathname: string;
  search: string;
  hash: string;
}

export function getApiMode(): ApiMode {
  return process.env.NEXT_PUBLIC_API_MODE === "helper" ? "helper" : "proxy";
}

export function isHelperMode(): boolean {
  return getApiMode() === "helper";
}

export function isValidHelperPort(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_HELPER_PORT &&
    value <= MAX_HELPER_PORT
  );
}

export function parseHelperPort(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed || !STRICT_DIGITS_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return isValidHelperPort(parsed) ? parsed : null;
}

export function isValidHelperToken(raw: string | null | undefined): raw is string {
  if (typeof raw !== "string") return false;
  return HELPER_TOKEN_RE.test(raw.trim());
}

export function loadHelperPairing(): HelperPairingConfig | null {
  if (!isHelperMode() || typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(HELPER_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { token?: unknown; port?: unknown };
    const token = typeof parsed?.token === "string" ? parsed.token.trim() : "";
    const port =
      typeof parsed?.port === "number"
        ? parsed.port
        : typeof parsed?.port === "string"
          ? parseHelperPort(parsed.port)
          : DEFAULT_HELPER_PORT;
    if (!isValidHelperToken(token) || !isValidHelperPort(port)) {
      return null;
    }
    return { token, port };
  } catch {
    return null;
  }
}

export function saveHelperPairing(config: HelperPairingConfig): boolean {
  if (!isHelperMode() || typeof window === "undefined") return false;
  const token = config.token.trim();
  if (!isValidHelperToken(token) || !isValidHelperPort(config.port)) {
    return false;
  }
  try {
    window.localStorage.setItem(
      HELPER_STORAGE_KEY,
      JSON.stringify({ token, port: config.port }),
    );
    return true;
  } catch {
    return false;
  }
}

export function clearHelperPairing(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(HELPER_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function parseManualPairingInput(
  rawInput: string,
  fallbackPort = DEFAULT_HELPER_PORT,
): { config: HelperPairingConfig | null; error: string | null } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { config: null, error: "Paste the pairing link or token from downlodly-helper." };
  }

  let candidateToken: string | null = null;
  let candidatePortRaw: string | null = null;

  if (trimmed.includes("#") || trimmed.includes("helper_token=")) {
    const hashIdx = trimmed.indexOf("#");
    const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : trimmed;
    const params = new URLSearchParams(fragment);
    candidateToken = params.get("helper_token");
    candidatePortRaw = params.get("port");
  } else {
    candidateToken = trimmed;
  }

  if (!isValidHelperToken(candidateToken)) {
    return {
      config: null,
      error: "Invalid pairing token format. Run `downlodly-helper pair` to copy a valid link.",
    };
  }

  let port = fallbackPort;
  if (candidatePortRaw !== null && candidatePortRaw.trim() !== "") {
    const parsedPort = parseHelperPort(candidatePortRaw);
    if (!parsedPort) {
      return {
        config: null,
        error: `Port must be between ${MIN_HELPER_PORT} and ${MAX_HELPER_PORT}.`,
      };
    }
    port = parsedPort;
  } else if (!isValidHelperPort(port)) {
    port = DEFAULT_HELPER_PORT;
  }

  return {
    config: { token: candidateToken.trim(), port },
    error: null,
  };
}

export function consumePairingFragment(): PairingFragmentResult {
  if (typeof window === "undefined") {
    return { found: false, saved: false, config: null, error: null };
  }
  const rawHash = window.location.hash;
  if (!rawHash || !rawHash.includes("helper_token")) {
    return { found: false, saved: false, config: null, error: null };
  }

  const params = new URLSearchParams(
    rawHash.startsWith("#") ? rawHash.slice(1) : rawHash,
  );
  if (!params.has("helper_token")) {
    return { found: false, saved: false, config: null, error: null };
  }

  const rawToken = params.get("helper_token");
  const rawPort = params.get("port");

  // Always strip the fragment immediately so tokens never remain in URL bar or history.
  try {
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${window.location.search}`,
    );
  } catch {
    // Ignore history API restrictions
  }

  // Only persist pairing tokens when running in helper mode.
  if (!isHelperMode()) {
    return { found: true, saved: false, config: null, error: null };
  }

  if (!isValidHelperToken(rawToken)) {
    return {
      found: true,
      saved: false,
      config: null,
      error: "The pairing link contained an invalid helper token.",
    };
  }

  let port = DEFAULT_HELPER_PORT;
  if (rawPort !== null && rawPort.trim() !== "") {
    const parsedPort = parseHelperPort(rawPort);
    if (!parsedPort) {
      return {
        found: true,
        saved: false,
        config: null,
        error: `The pairing link port must be between ${MIN_HELPER_PORT} and ${MAX_HELPER_PORT}.`,
      };
    }
    port = parsedPort;
  }

  const config: HelperPairingConfig = {
    token: rawToken.trim(),
    port,
  };
  const saved = saveHelperPairing(config);
  return {
    found: true,
    saved,
    config: saved ? config : null,
    error: saved ? null : "Could not save pairing token in browser storage.",
  };
}

export function isSameOriginHelperLocation(
  loc?: LocationLike,
  pairedPort?: number | null,
): boolean {
  const target = loc ?? (typeof window !== "undefined" ? window.location : undefined);
  if (!target) return false;
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1") {
    return false;
  }
  const locPort = parseHelperPort(target.port);
  if (!locPort) return false;
  if (isValidHelperPort(pairedPort) && locPort === pairedPort) {
    return true;
  }
  // Distinguish `next dev` / `next start` on 127.0.0.1:3000 from helper `--serve-ui`.
  return locPort !== 3000;
}

export function getHelperPort(overridePort?: number | null): number {
  if (isValidHelperPort(overridePort)) return overridePort;
  const pairing = loadHelperPairing();
  if (pairing && isValidHelperPort(pairing.port)) return pairing.port;
  if (typeof window !== "undefined" && isSameOriginHelperLocation(window.location)) {
    const locPort = parseHelperPort(window.location.port);
    if (locPort) return locPort;
  }
  return DEFAULT_HELPER_PORT;
}

export function getHelperBaseUrl(overridePort?: number | null): string {
  const pairing = loadHelperPairing();
  const effectivePort = isValidHelperPort(overridePort)
    ? overridePort
    : pairing?.port ?? getHelperPort();

  if (
    typeof window !== "undefined" &&
    isSameOriginHelperLocation(window.location, effectivePort)
  ) {
    return window.location.origin.replace(/\/+$/, "");
  }
  return `http://127.0.0.1:${effectivePort}`;
}

export function getHelperAuthHeaders(jobToken?: string): Record<string, string> {
  if (!isHelperMode()) return {};
  const headers: Record<string, string> = {};
  const pairing = loadHelperPairing();
  if (pairing?.token) {
    headers.Authorization = `Bearer ${pairing.token}`;
  }
  const trimmedJobToken = jobToken?.trim();
  if (trimmedJobToken) {
    headers["X-Job-Token"] = trimmedJobToken;
  }
  return headers;
}

export function isSafariBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (!/Safari/i.test(ua)) return false;
  // Exclude Chrome, Edge, Chromium, Firefox, Opera, Vivaldi, Brave/Android WebView, etc.
  if (
    /Chrome|Chromium|CriOS|Edg|EdgiOS|EdgA|OPR|Opera|FxiOS|Firefox|SamsungBrowser|Vivaldi|DuckDuckGo|Android/i.test(
      ua,
    )
  ) {
    return false;
  }
  return true;
}

export async function queryLoopbackNetworkPermission(): Promise<
  PermissionState | "unsupported"
> {
  if (typeof navigator === "undefined" || !navigator.permissions?.query) {
    return "unsupported";
  }
  try {
    const status = await navigator.permissions.query({
      name: "loopback-network" as PermissionName,
    });
    return status.state;
  } catch {
    return "unsupported";
  }
}

export function getHelperStartCommand(port = DEFAULT_HELPER_PORT): string {
  return port === DEFAULT_HELPER_PORT
    ? "downlodly-helper start"
    : `downlodly-helper start --port ${port}`;
}

export function getHelperPairCommand(
  port = DEFAULT_HELPER_PORT,
  serveUi = false,
): string {
  const parts = ["downlodly-helper", "pair"];
  if (serveUi) parts.push("--serve-ui");
  if (port !== DEFAULT_HELPER_PORT) parts.push("--port", String(port));
  parts.push("--open");
  return parts.join(" ");
}

export function getHelperServeUiCommand(port = DEFAULT_HELPER_PORT): string {
  return port === DEFAULT_HELPER_PORT
    ? "downlodly-helper start --serve-ui"
    : `downlodly-helper start --serve-ui --port ${port}`;
}

async function fetchWithShortTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      cache: "no-store",
      signal: controller.signal,
    });
  } finally {
    window.clearTimeout(timer);
  }
}

export async function checkHelperConnection(options: {
  userInitiated?: boolean;
  pairingOverride?: HelperPairingConfig | null;
} = {}): Promise<HelperConnectionState> {
  const pairing =
    options.pairingOverride !== undefined
      ? options.pairingOverride
      : loadHelperPairing();
  const port = getHelperPort(pairing?.port);
  const sameOrigin = isSameOriginHelperLocation(undefined, pairing?.port);
  const baseUrl = getHelperBaseUrl(port);

  if (!isHelperMode()) {
    return {
      status: "idle",
      port,
      baseUrl: "",
      sameOrigin: false,
      info: null,
      protocol: null,
      message: null,
    };
  }

  // Safari blocks HTTPS web apps from contacting http://127.0.0.1.
  if (!sameOrigin && isSafariBrowser()) {
    return {
      status: "safari_unsupported",
      port,
      baseUrl,
      sameOrigin,
      info: null,
      protocol: null,
      message:
        "Safari blocks cross-origin requests from HTTPS pages to your local helper.",
    };
  }

  if (!sameOrigin) {
    const permission = await queryLoopbackNetworkPermission();
    if (permission === "denied") {
      return {
        status: "permission_blocked",
        port,
        baseUrl,
        sameOrigin,
        info: null,
        protocol: null,
        message:
          "Browser access to your local device (loopback network) is currently blocked.",
      };
    }
  }

  // Never fire an unprompted loopback request on cold first load before a user gesture if unpaired.
  if (!options.userInitiated && !sameOrigin && !pairing) {
    return {
      status: "pairing_needed",
      port,
      baseUrl,
      sameOrigin,
      info: null,
      protocol: null,
      message: null,
    };
  }

  let healthData: HelperHealthResponse | null = null;
  try {
    const healthRes = await fetchWithShortTimeout(
      `${baseUrl}/api/health`,
      { method: "GET" },
      2500,
    );
    if (!healthRes.ok) {
      return {
        status: "not_running",
        port,
        baseUrl,
        sameOrigin,
        info: null,
        protocol: null,
        message:
          healthRes.status === 403
            ? "The local helper rejected this site origin. Start it with the matching --origin flag."
            : `Local helper responded with HTTP ${healthRes.status}.`,
      };
    }
    healthData = (await healthRes.json()) as HelperHealthResponse;
  } catch {
    if (!sameOrigin) {
      const afterPermission = await queryLoopbackNetworkPermission();
      if (afterPermission === "denied") {
        return {
          status: "permission_blocked",
          port,
          baseUrl,
          sameOrigin,
          info: null,
          protocol: null,
          message:
            "Browser access to your local device (loopback network) was blocked.",
        };
      }
    }
    return {
      status: "not_running",
      port,
      baseUrl,
      sameOrigin,
      info: null,
      protocol: null,
      message: null,
    };
  }

  const healthProtocol =
    typeof healthData?.protocol === "number" ? healthData.protocol : null;
  if (healthProtocol === null || healthProtocol !== REQUIRED_PROTOCOL_VERSION) {
    return {
      status: "outdated_protocol",
      port,
      baseUrl,
      sameOrigin,
      info: null,
      protocol: healthProtocol,
      message:
        healthProtocol === null
          ? "The service on this port did not report a helper protocol version."
          : `Expected protocol v${REQUIRED_PROTOCOL_VERSION}, received v${healthProtocol}.`,
    };
  }

  if (!pairing) {
    return {
      status: "pairing_needed",
      port,
      baseUrl,
      sameOrigin,
      info: null,
      protocol: healthProtocol,
      message:
        "Helper is reachable. Open the pairing link from downlodly-helper to authorize this browser.",
    };
  }

  try {
    const infoRes = await fetchWithShortTimeout(
      `${baseUrl}/api/info`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${pairing.token}`,
        },
      },
      3000,
    );

    if (infoRes.status === 401) {
      return {
        status: "pairing_needed",
        port,
        baseUrl,
        sameOrigin,
        info: null,
        protocol: healthProtocol,
        message:
          "Your saved pairing token is invalid or was rotated. Re-pair using a fresh link.",
      };
    }

    if (!infoRes.ok) {
      return {
        status: "not_running",
        port,
        baseUrl,
        sameOrigin,
        info: null,
        protocol: healthProtocol,
        message:
          infoRes.status === 403
            ? "The local helper rejected this website origin. Restart with the matching --origin (or --dev)."
            : `Could not read helper status (HTTP ${infoRes.status}).`,
      };
    }

    const info = (await infoRes.json()) as HelperInfoResponse;
    if (info.protocol !== REQUIRED_PROTOCOL_VERSION) {
      return {
        status: "outdated_protocol",
        port,
        baseUrl,
        sameOrigin,
        info: null,
        protocol: info.protocol,
        message: `Expected protocol v${REQUIRED_PROTOCOL_VERSION}, received v${info.protocol}.`,
      };
    }

    return {
      status: "connected",
      port,
      baseUrl,
      sameOrigin,
      info,
      protocol: info.protocol,
      message: null,
    };
  } catch {
    if (!sameOrigin) {
      const afterPermission = await queryLoopbackNetworkPermission();
      if (afterPermission === "denied") {
        return {
          status: "permission_blocked",
          port,
          baseUrl,
          sameOrigin,
          info: null,
          protocol: healthProtocol,
          message:
            "Browser access to your local device (loopback network) was blocked.",
        };
      }
    }
    return {
      status: "not_running",
      port,
      baseUrl,
      sameOrigin,
      info: null,
      protocol: healthProtocol,
      message: "Lost connection to the local helper while verifying pairing.",
    };
  }
}
