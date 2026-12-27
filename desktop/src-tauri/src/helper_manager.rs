use crate::config::{
    build_augmented_path, config_path, downloads_dir, ffmpeg_install_hint, find_executable,
    install_stamp_path, load_or_create_pairing_token, managed_uv_bin, tools_dir, uv_download_url,
    venv_dir, venv_helper_bin, venv_python, DEFAULT_HELPER_PORT, REQUIRED_PROTOCOL_VERSION,
    STRICT_BIND_HOST,
};
use reqwest::blocking::Client;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{BufRead, BufReader, Cursor, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const MAX_LOG_LINES: usize = 120;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SetupPhase {
    Starting,
    InstallingUv,
    CreatingEnv,
    InstallingHelper,
    CheckingTools,
    MissingFfmpeg,
    StartingHelper,
    Ready,
    Error,
}

#[derive(Debug, Clone, Serialize)]
pub struct ToolStatus {
    pub ffmpeg: bool,
    pub ffprobe: bool,
    pub deno: bool,
    pub node: bool,
    pub install_hint: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SetupSnapshot {
    pub phase: SetupPhase,
    pub progress: u8,
    pub title: String,
    pub message: String,
    pub details: String,
    pub tools: ToolStatus,
    pub port: u16,
    pub downloads_dir: String,
    pub error: Option<String>,
}

pub const ACTION_CHECK_UPDATES: &str = "[DOWNLODLY_ACTION] CHECK_UPDATES";

type ActionCallback = Arc<dyn Fn(&str) + Send + Sync>;

struct InnerState {
    child: Option<Child>,
    snapshot: SetupSnapshot,
    logs: Vec<String>,
    secret: Option<String>,
    on_action: Option<ActionCallback>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActiveDownloadState {
    Idle,
    Active(u64),
    Unknown,
}

pub struct HelperManager {
    inner: Mutex<InnerState>,
    allow_missing_ffmpeg: AtomicBool,
    busy: AtomicBool,
}

impl HelperManager {
    pub fn new() -> Self {
        let tools = detect_tools();
        let initial = SetupSnapshot {
            phase: SetupPhase::Starting,
            progress: 8,
            title: "Starting Downlodly".to_string(),
            message: "Preparing your local downloader environment...".to_string(),
            details: String::new(),
            tools,
            port: DEFAULT_HELPER_PORT,
            downloads_dir: downloads_dir().display().to_string(),
            error: None,
        };
        Self {
            inner: Mutex::new(InnerState {
                child: None,
                snapshot: initial,
                logs: Vec::new(),
                secret: None,
                on_action: None,
            }),
            allow_missing_ffmpeg: AtomicBool::new(false),
            busy: AtomicBool::new(false),
        }
    }

    pub fn set_action_handler<F>(&self, handler: F)
    where
        F: Fn(&str) + Send + Sync + 'static,
    {
        if let Ok(mut g) = self.inner.lock() {
            g.on_action = Some(Arc::new(handler));
        }
    }

    pub fn allow_missing_ffmpeg(&self) {
        self.allow_missing_ffmpeg.store(true, Ordering::SeqCst);
    }

    pub fn snapshot(&self) -> SetupSnapshot {
        self.inner
            .lock()
            .map(|g| g.snapshot.clone())
            .unwrap_or_else(|_| SetupSnapshot {
                phase: SetupPhase::Error,
                progress: 0,
                title: "Unable to read status".to_string(),
                message: "Please restart Downlodly.".to_string(),
                details: String::new(),
                tools: detect_tools(),
                port: DEFAULT_HELPER_PORT,
                downloads_dir: downloads_dir().display().to_string(),
                error: Some("State lock unavailable.".to_string()),
            })
    }

    pub fn try_begin_start(&self) -> bool {
        self.busy
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    pub fn finish_start(&self) {
        self.busy.store(false, Ordering::SeqCst);
    }

    fn set_secret(&self, token: &str) {
        if let Ok(mut g) = self.inner.lock() {
            g.secret = Some(token.to_string());
        }
    }

    pub fn push_log(&self, line: impl Into<String>) {
        let raw = line.into();
        if let Ok(mut g) = self.inner.lock() {
            let clean = match &g.secret {
                Some(sec) if !sec.is_empty() => raw.replace(sec, "[redacted]"),
                _ => raw,
            };
            if g.logs.len() >= MAX_LOG_LINES {
                let overflow = g.logs.len() - MAX_LOG_LINES + 1;
                g.logs.drain(0..overflow);
            }
            g.logs.push(clean);
            g.snapshot.details = g.logs.join("\n");
        }
    }

    fn update_state(
        &self,
        phase: SetupPhase,
        progress: u8,
        title: impl Into<String>,
        message: impl Into<String>,
        error: Option<String>,
        emit: &dyn Fn(&SetupSnapshot),
    ) {
        let snap = if let Ok(mut g) = self.inner.lock() {
            g.snapshot.phase = phase;
            g.snapshot.progress = progress;
            g.snapshot.title = title.into();
            g.snapshot.message = message.into();
            g.snapshot.tools = detect_tools();
            g.snapshot.error = error;
            g.snapshot.details = g.logs.join("\n");
            Some(g.snapshot.clone())
        } else {
            None
        };
        if let Some(s) = snap {
            emit(&s);
        }
    }

    pub fn ensure_started(
        self: &Arc<Self>,
        ui_dir: Option<&Path>,
        wheels_dir: Option<&Path>,
        emit: impl Fn(&SetupSnapshot),
    ) -> Result<Option<String>, String> {
        // Ensure local Downloads/Downlodly exists early.
        let dl_dir = downloads_dir();
        if let Err(err) = fs::create_dir_all(&dl_dir) {
            self.push_log(format!("Could not create downloads folder: {err}"));
        }

        let cfg_file = config_path();
        let token = load_or_create_pairing_token(&cfg_file)?;
        self.set_secret(&token);

        let port = DEFAULT_HELPER_PORT;
        let app_ver = env!("CARGO_PKG_VERSION");
        let pair_url = format!(
            "http://{STRICT_BIND_HOST}:{port}/?v={app_ver}#helper_token={token}&port={port}"
        );

        // Fast path: check if an already-running compatible helper with our pairing token is up.
        match probe_existing_helper(port, &token) {
            ExistingHelper::Compatible => {
                self.push_log("Reusing running compatible local helper on 127.0.0.1:17860.");
                self.update_state(
                    SetupPhase::Ready,
                    100,
                    "Ready",
                    "Opening Downlodly...",
                    None,
                    &emit,
                );
                return Ok(Some(pair_url));
            }
            ExistingHelper::Conflict(reason) => {
                self.update_state(
                    SetupPhase::Error,
                    0,
                    "Port 17860 is already in use",
                    reason.clone(),
                    Some(reason.clone()),
                    &emit,
                );
                return Err(reason);
            }
            ExistingHelper::NotRunning => {}
        }

        // Step 1: Resolve or bootstrap `uv`.
        let uv_bin = match find_executable("uv") {
            Some(found) => {
                self.push_log(format!("Found uv at {}", found.display()));
                found
            }
            None => {
                self.update_state(
                    SetupPhase::InstallingUv,
                    22,
                    "Downloading runtime manager",
                    "Fetching the official uv runtime tool once (no terminal required)...",
                    None,
                    &emit,
                );
                let downloaded = download_uv(self)?;
                self.push_log(format!("Installed managed uv at {}", downloaded.display()));
                downloaded
            }
        };

        // Step 2: Create isolated Python 3.12 virtual environment.
        let py_exe = venv_python();
        if !py_exe.is_file() {
            self.update_state(
                SetupPhase::CreatingEnv,
                42,
                "Setting up private runtime",
                "Preparing an isolated Python environment for Downlodly...",
                None,
                &emit,
            );
            create_venv(&uv_bin, &venv_dir(), self)?;
        }

        // Step 3: Install or refresh `downlodly-helper` inside the venv.
        let helper_bin = venv_helper_bin();
        let (install_source, stamp, reinstall_helper_only) = resolve_install_source(wheels_dir);
        let current_stamp = fs::read_to_string(install_stamp_path()).unwrap_or_default();
        if stamp_needs_reinstall(helper_bin.is_file(), &current_stamp, &stamp) {
            self.update_state(
                SetupPhase::InstallingHelper,
                64,
                "Installing Downlodly helper",
                "Installing yt-dlp and local media dependencies...",
                None,
                &emit,
            );
            install_helper(&uv_bin, &py_exe, &install_source, reinstall_helper_only, self)?;
            if let Err(err) = write_install_stamp(&install_stamp_path(), &stamp) {
                self.push_log(format!("Could not save helper install stamp: {err}"));
            }
        } else {
            self.push_log("Helper environment already up to date.");
        }

        // Step 4: Friendly check for ffmpeg / ffprobe / deno.
        self.update_state(
            SetupPhase::CheckingTools,
            80,
            "Checking media tools",
            "Verifying ffmpeg, ffprobe, and JavaScript runtime...",
            None,
            &emit,
        );
        let tools = detect_tools();
        if (!tools.ffmpeg || !tools.ffprobe) && !self.allow_missing_ffmpeg.load(Ordering::SeqCst) {
            self.push_log(format!(
                "Missing ffmpeg/ffprobe (ffmpeg={}, ffprobe={}, deno={}, node={})",
                tools.ffmpeg, tools.ffprobe, tools.deno, tools.node
            ));
            self.update_state(
                SetupPhase::MissingFfmpeg,
                80,
                "Install FFmpeg for full quality",
                "FFmpeg is needed to merge 1080p/4K streams and convert audio. You can install it now or continue anyway.",
                None,
                &emit,
            );
            return Ok(None);
        }

        // Step 5: Locate static UI directory bundled in Tauri resources (or repo dev build).
        let resolved_ui = resolve_ui_dir(ui_dir).ok_or_else(|| {
            let msg = "Bundled Downlodly UI assets were not found. Reinstall Downlodly Desktop.".to_string();
            self.update_state(
                SetupPhase::Error,
                0,
                "Missing app files",
                msg.clone(),
                Some(msg.clone()),
                &emit,
            );
            msg
        })?;

        // Step 6: Spawn downlodly-helper strictly bound to 127.0.0.1:17860.
        self.update_state(
            SetupPhase::StartingHelper,
            90,
            "Starting local helper",
            "Launching Downlodly securely on this device...",
            None,
            &emit,
        );

        let mut cmd = hidden_command(&helper_bin);
        cmd.arg("start")
            .arg("--port")
            .arg(port.to_string())
            .arg("--config")
            .arg(&cfg_file)
            .arg("--save-dir")
            .arg(&dl_dir)
            .arg("--serve-ui")
            .arg(&resolved_ui)
            .arg("--no-browser")
            .env("PATH", build_augmented_path())
            .env("DOWNLODLY_DESKTOP_APP", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start downlodly-helper: {e}"))?;

        if let Some(stdout) = child.stdout.take() {
            let mgr = Arc::clone(self);
            thread::spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if line.trim() == ACTION_CHECK_UPDATES {
                        let cb = mgr.inner.lock().ok().and_then(|g| g.on_action.clone());
                        if let Some(handler) = cb {
                            handler(ACTION_CHECK_UPDATES);
                        }
                        continue;
                    }
                    mgr.push_log(line);
                }
            });
        }
        if let Some(stderr) = child.stderr.take() {
            let mgr = Arc::clone(self);
            thread::spawn(move || {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    mgr.push_log(line);
                }
            });
        }

        if let Ok(mut g) = self.inner.lock() {
            g.child = Some(child);
        }

        // Step 7: Poll /api/health until ready (up to 30 seconds).
        let deadline = Instant::now() + Duration::from_secs(30);
        let client = Client::builder()
            .timeout(Duration::from_millis(800))
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))?;
        let health_url = format!("http://{STRICT_BIND_HOST}:{port}/api/health");

        while Instant::now() < deadline {
            if let Ok(mut g) = self.inner.lock() {
                if let Some(ch) = g.child.as_mut() {
                    if let Ok(Some(status)) = ch.try_wait() {
                        g.child = None;
                        let msg = format!("Local helper exited unexpectedly (code {status}).");
                        drop(g);
                        self.update_state(
                            SetupPhase::Error,
                            0,
                            "Helper failed to start",
                            msg.clone(),
                            Some(msg.clone()),
                            &emit,
                        );
                        return Err(msg);
                    }
                }
            }

            if let Ok(resp) = client.get(&health_url).send() {
                if resp.status().is_success() {
                    if let Ok(json) = resp.json::<Value>() {
                        if json.get("protocol").and_then(|v| v.as_u64())
                            == Some(REQUIRED_PROTOCOL_VERSION)
                        {
                            self.update_state(
                                SetupPhase::Ready,
                                100,
                                "Ready",
                                "Opening Downlodly...",
                                None,
                                &emit,
                            );
                            return Ok(Some(pair_url));
                        }
                    }
                }
            }

            thread::sleep(Duration::from_millis(250));
        }

        self.stop();
        let msg = "Timed out waiting for the local helper to start on 127.0.0.1:17860.".to_string();
        self.update_state(
            SetupPhase::Error,
            0,
            "Helper startup timed out",
            msg.clone(),
            Some(msg.clone()),
            &emit,
        );
        Err(msg)
    }

    pub fn is_child_alive(&self) -> bool {
        if let Ok(mut g) = self.inner.lock() {
            if let Some(ch) = g.child.as_mut() {
                match ch.try_wait() {
                    Ok(None) => return true,
                    Ok(Some(_)) => {
                        g.child = None;
                        return false;
                    }
                    Err(_) => return true,
                }
            }
        }
        false
    }

    fn fetch_helper_info(&self) -> Option<Value> {
        let token = self
            .inner
            .lock()
            .ok()
            .and_then(|g| g.secret.clone())
            .or_else(|| load_or_create_pairing_token(&config_path()).ok())?;
        let client = Client::builder()
            .timeout(Duration::from_millis(1200))
            .build()
            .ok()?;
        let info_url = format!("http://{STRICT_BIND_HOST}:{DEFAULT_HELPER_PORT}/api/info");
        let resp = client
            .get(&info_url)
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        resp.json::<Value>().ok()
    }

    pub fn active_download_state(&self) -> ActiveDownloadState {
        if let Some(info) = self.fetch_helper_info() {
            if let Some(active) = info.get("active_jobs").and_then(|v| v.as_u64()) {
                return if active > 0 {
                    ActiveDownloadState::Active(active)
                } else {
                    ActiveDownloadState::Idle
                };
            }
            // Older helper without `active_jobs`: fail safe rather than killing an unknown job.
            return ActiveDownloadState::Unknown;
        }
        if self.is_child_alive() {
            ActiveDownloadState::Unknown
        } else {
            ActiveDownloadState::Idle
        }
    }

    pub fn installed_ytdlp_version(&self) -> Option<String> {
        let info = self.fetch_helper_info()?;
        let version = info.get("ytdlp_version")?.as_str()?.trim();
        if version.is_empty() || version == "unknown" {
            return None;
        }
        Some(version.to_string())
    }

    pub fn stop(&self) {
        let maybe_child = self.inner.lock().ok().and_then(|mut g| g.child.take());
        if let Some(mut child) = maybe_child {
            let pid = child.id();
            #[cfg(windows)]
            {
                let _ = hidden_command("taskkill")
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                let _ = child.kill();
                let _ = child.wait();
            }
            #[cfg(unix)]
            {
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGTERM);
                }
                let deadline = Instant::now() + Duration::from_secs(2);
                let mut exited = false;
                while Instant::now() < deadline {
                    if let Ok(Some(_)) = child.try_wait() {
                        exited = true;
                        break;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                if !exited {
                    unsafe {
                        libc::kill(-(pid as i32), libc::SIGKILL);
                    }
                    let _ = child.wait();
                }
            }
            self.push_log(format!("Stopped local helper process tree (PID {pid})."));
        }
    }

    pub fn update_ytdlp(&self) -> Result<String, String> {
        let py_exe = venv_python();
        if !py_exe.is_file() {
            return Err("Downlodly runtime is not initialized yet. Open Downlodly first.".to_string());
        }

        let output = if let Some(uv_bin) = find_executable("uv") {
            hidden_command(&uv_bin)
                .args([
                    "pip",
                    "install",
                    "--python",
                    &py_exe.to_string_lossy(),
                    "--upgrade",
                    "yt-dlp[default]",
                    "yt-dlp-ejs",
                ])
                .env("PATH", build_augmented_path())
                .output()
        } else {
            hidden_command(&py_exe)
                .args([
                    "-m",
                    "pip",
                    "install",
                    "--upgrade",
                    "yt-dlp[default]",
                    "yt-dlp-ejs",
                ])
                .env("PATH", build_augmented_path())
                .output()
        }
        .map_err(|e| format!("Could not run yt-dlp update: {e}"))?;

        let combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        for line in combined.lines() {
            if !line.trim().is_empty() {
                self.push_log(line.to_string());
            }
        }

        if output.status.success() {
            Ok("yt-dlp and yt-dlp-ejs were updated. Restart the helper from the tray menu to use the new version.".to_string())
        } else {
            let tail = combined
                .lines()
                .rev()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("Unknown updater error.");
            Err(format!("Update failed: {tail}"))
        }
    }
}

impl Default for HelperManager {
    fn default() -> Self {
        Self::new()
    }
}

enum ExistingHelper {
    NotRunning,
    Compatible,
    Conflict(String),
}

fn probe_existing_helper(port: u16, token: &str) -> ExistingHelper {
    let client = match Client::builder().timeout(Duration::from_millis(800)).build() {
        Ok(c) => c,
        Err(_) => return ExistingHelper::NotRunning,
    };
    let health_url = format!("http://{STRICT_BIND_HOST}:{port}/api/health");
    let health_resp = match client.get(&health_url).send() {
        Ok(r) => r,
        Err(_) => return ExistingHelper::NotRunning,
    };
    if !health_resp.status().is_success() {
        return ExistingHelper::Conflict(format!(
            "Another service is already using 127.0.0.1:{port} (HTTP {}). Close it and try again.",
            health_resp.status()
        ));
    }
    let health_json = health_resp.json::<Value>().unwrap_or(Value::Null);
    if health_json.get("protocol").and_then(|v| v.as_u64()) != Some(REQUIRED_PROTOCOL_VERSION) {
        return ExistingHelper::Conflict(format!(
            "Port {port} is occupied by a different app or outdated helper version."
        ));
    }

    let info_url = format!("http://{STRICT_BIND_HOST}:{port}/api/info");
    match client
        .get(&info_url)
        .header("Authorization", format!("Bearer {token}"))
        .send()
    {
        Ok(r) if r.status().is_success() => {
            let info = r.json::<Value>().unwrap_or(Value::Null);
            let expected = env!("CARGO_PKG_VERSION");
            let running = info
                .get("helper_version")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if !running.is_empty() && running != expected {
                return ExistingHelper::Conflict(format!(
                    "An older Downlodly helper (v{running}) is still running on port {port}. Close it from the tray menu and reopen Downlodly."
                ));
            }
            ExistingHelper::Compatible
        }
        _ => ExistingHelper::Conflict(format!(
            "Another Downlodly helper instance is running on port {port} with a different token. Stop it and click Try again."
        )),
    }
}

pub fn detect_tools() -> ToolStatus {
    ToolStatus {
        ffmpeg: find_executable("ffmpeg").is_some(),
        ffprobe: find_executable("ffprobe").is_some(),
        deno: find_executable("deno").is_some(),
        node: find_executable("node").is_some(),
        install_hint: ffmpeg_install_hint().to_string(),
    }
}

fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn compute_file_sha256(path: &Path) -> Result<String, std::io::Error> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let read = file.read(&mut buf)?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

fn build_wheel_stamp(wheel_path: &Path) -> String {
    let name = wheel_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("bundled-wheel");
    match compute_file_sha256(wheel_path) {
        Ok(hash) => format!("wheel:{name}:sha256:{hash}"),
        Err(_) => {
            let len = fs::metadata(wheel_path).map(|m| m.len()).unwrap_or(0);
            format!("wheel:{name}:len:{len}")
        }
    }
}

fn stamp_needs_reinstall(helper_bin_exists: bool, current_stamp: &str, desired_stamp: &str) -> bool {
    !helper_bin_exists || current_stamp.trim() != desired_stamp.trim()
}

fn write_install_stamp(path: &Path, stamp: &str) -> Result<(), std::io::Error> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, stamp)?;
    fs::rename(&tmp, path)
}

fn helper_install_args(
    py_exe: &Path,
    source: &str,
    reinstall_helper_only: bool,
) -> Vec<String> {
    let mut args = vec![
        "pip".to_string(),
        "install".to_string(),
        "--python".to_string(),
        py_exe.to_string_lossy().to_string(),
    ];
    if reinstall_helper_only {
        // Reinstall only `downlodly-helper` so rebuilt wheels with the same version string
        // always replace the old package while preserving a newer user-updated `yt-dlp`.
        args.push("--reinstall-package".to_string());
        args.push("downlodly-helper".to_string());
    } else {
        args.push("--upgrade".to_string());
    }
    args.push(source.to_string());
    args
}

fn resolve_install_source(wheels_dir: Option<&Path>) -> (String, String, bool) {
    if let Ok(override_src) = std::env::var("DOWNLODLY_HELPER_SOURCE") {
        let trimmed = override_src.trim();
        if !trimmed.is_empty() {
            let path = Path::new(trimmed);
            let stamp = if path.is_file() && trimmed.ends_with(".whl") {
                format!("env:{}", build_wheel_stamp(path))
            } else {
                format!("env:{trimmed}")
            };
            return (trimmed.to_string(), stamp, true);
        }
    }
    if let Some(dir) = wheels_dir {
        if let Ok(entries) = fs::read_dir(dir) {
            let mut wheels: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.is_file()
                        && p.file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|n| n.starts_with("downlodly_helper-") && n.ends_with(".whl"))
                })
                .collect();
            wheels.sort();
            if let Some(wheel) = wheels.pop() {
                let stamp = build_wheel_stamp(&wheel);
                return (wheel.to_string_lossy().to_string(), stamp, true);
            }
        }
    }
    (
        "downlodly-helper>=1.0.5".to_string(),
        "pypi:downlodly-helper>=1.0.5".to_string(),
        false,
    )
}

fn resolve_ui_dir(resource_ui: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = resource_ui {
        if dir.is_dir() && dir.join("index.html").is_file() {
            return Some(dir.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        for cand in [
            cwd.join("frontend").join("out"),
            cwd.join("..").join("frontend").join("out"),
            cwd.join("..").join("..").join("frontend").join("out"),
        ] {
            if cand.is_dir() && cand.join("index.html").is_file() {
                return Some(cand);
            }
        }
    }
    None
}

fn download_uv(mgr: &HelperManager) -> Result<PathBuf, String> {
    let url = uv_download_url()?;
    let target_dir = tools_dir();
    fs::create_dir_all(&target_dir)
        .map_err(|e| format!("Could not create tools directory: {e}"))?;

    mgr.push_log(format!("Downloading uv from {url}"));
    let client = Client::builder()
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let bytes = client
        .get(url)
        .send()
        .and_then(|r| r.error_for_status())
        .and_then(|r| r.bytes())
        .map_err(|e| format!("Could not download uv: {e}"))?;

    let out_path = managed_uv_bin();

    #[cfg(windows)]
    {
        let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
            .map_err(|e| format!("Could not open uv zip archive: {e}"))?;
        let mut found = false;
        for i in 0..archive.len() {
            let mut entry = archive
                .by_index(i)
                .map_err(|e| format!("Invalid zip entry: {e}"))?;
            let is_uv_exe = Path::new(entry.name())
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("uv.exe"));
            if is_uv_exe {
                let mut out_file = fs::File::create(&out_path)
                    .map_err(|e| format!("Could not write uv.exe: {e}"))?;
                std::io::copy(&mut entry, &mut out_file)
                    .map_err(|e| format!("Could not extract uv.exe: {e}"))?;
                found = true;
                break;
            }
        }
        if !found {
            return Err("Downloaded uv archive did not contain uv.exe.".to_string());
        }
    }

    #[cfg(not(windows))]
    {
        let gz = flate2::read::GzDecoder::new(Cursor::new(bytes));
        let mut archive = tar::Archive::new(gz);
        let mut found = false;
        for entry_res in archive
            .entries()
            .map_err(|e| format!("Could not read uv tar archive: {e}"))?
        {
            let mut entry = entry_res.map_err(|e| format!("Invalid tar entry: {e}"))?;
            let is_uv = entry
                .path()
                .ok()
                .and_then(|p| p.file_name().map(|n| n.to_os_string()))
                .is_some_and(|n| n == "uv");
            if is_uv {
                let mut out_file = fs::File::create(&out_path)
                    .map_err(|e| format!("Could not write uv binary: {e}"))?;
                std::io::copy(&mut entry, &mut out_file)
                    .map_err(|e| format!("Could not extract uv binary: {e}"))?;
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(0o755));
                found = true;
                break;
            }
        }
        if !found {
            return Err("Downloaded uv archive did not contain the uv binary.".to_string());
        }
    }

    Ok(out_path)
}

fn create_venv(uv_bin: &Path, target_venv: &Path, mgr: &HelperManager) -> Result<(), String> {
    if let Some(parent) = target_venv.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Could not create runtime folder: {e}"))?;
    }
    mgr.push_log(format!("Creating Python 3.12 venv at {}", target_venv.display()));
    let output = hidden_command(uv_bin)
        .args(["venv", "--python", "3.12", &target_venv.to_string_lossy()])
        .env("PATH", build_augmented_path())
        .output()
        .map_err(|e| format!("Could not invoke uv venv: {e}"))?;

    for line in String::from_utf8_lossy(&output.stdout).lines() {
        mgr.push_log(line.to_string());
    }
    for line in String::from_utf8_lossy(&output.stderr).lines() {
        mgr.push_log(line.to_string());
    }
    if !output.status.success() {
        return Err("Failed to create the isolated Python 3.12 environment.".to_string());
    }
    Ok(())
}

fn install_helper(
    uv_bin: &Path,
    py_exe: &Path,
    source: &str,
    reinstall_helper_only: bool,
    mgr: &HelperManager,
) -> Result<(), String> {
    mgr.push_log(format!("Installing downlodly-helper from {source}"));
    let args = helper_install_args(py_exe, source, reinstall_helper_only);
    let output = hidden_command(uv_bin)
        .args(&args)
        .env("PATH", build_augmented_path())
        .output()
        .map_err(|e| format!("Could not invoke uv pip install: {e}"))?;

    for line in String::from_utf8_lossy(&output.stdout).lines() {
        mgr.push_log(line.to_string());
    }
    for line in String::from_utf8_lossy(&output.stderr).lines() {
        mgr.push_log(line.to_string());
    }
    if !output.status.success() {
        return Err("Failed to install downlodly-helper dependencies. Check your internet connection and click Try again.".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn wheel_stamp_changes_when_bytes_change_with_same_filename() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("downlodly-wheel-test-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        let wheel = dir.join("downlodly_helper-1.0.0-py3-none-any.whl");

        fs::write(&wheel, b"wheel-bytes-v1").unwrap();
        let stamp_v1 = build_wheel_stamp(&wheel);
        assert!(stamp_v1.starts_with("wheel:downlodly_helper-1.0.0-py3-none-any.whl:sha256:"));

        fs::write(&wheel, b"wheel-bytes-v2").unwrap();
        let stamp_v2 = build_wheel_stamp(&wheel);
        assert_ne!(stamp_v1, stamp_v2);

        // Legacy v1.0.1 stamp without sha256 always triggers reinstall.
        assert!(stamp_needs_reinstall(
            true,
            "wheel:downlodly_helper-1.0.0-py3-none-any.whl",
            &stamp_v2
        ));
        assert!(!stamp_needs_reinstall(true, &stamp_v2, &stamp_v2));
        assert!(stamp_needs_reinstall(false, &stamp_v2, &stamp_v2));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn wheel_install_args_reinstall_helper_without_forcing_ytdlp_upgrade() {
        let py = Path::new("/venv/bin/python");
        let wheel_args = helper_install_args(py, "/wheels/downlodly_helper-1.0.5.whl", true);
        assert!(wheel_args.contains(&"--reinstall-package".to_string()));
        assert!(wheel_args.contains(&"downlodly-helper".to_string()));
        assert!(!wheel_args.contains(&"--upgrade".to_string()));

        let pypi_args = helper_install_args(py, "downlodly-helper>=1.0.5", false);
        assert!(pypi_args.contains(&"--upgrade".to_string()));
    }
}
