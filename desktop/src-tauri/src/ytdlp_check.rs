use crate::config::ytdlp_check_stamp_path;
use crate::helper_manager::HelperManager;
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::menu::MenuItem;
use tauri::{AppHandle, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

const CHECK_INTERVAL_SECS: u64 = 24 * 60 * 60;
const STARTUP_CHECK_DELAY: Duration = Duration::from_secs(12);
const PYPI_YTDLP_URL: &str = "https://pypi.org/pypi/yt-dlp/json";
pub const DEFAULT_UPDATE_MENU_LABEL: &str = "Update yt-dlp";

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct CheckState {
    last_checked_unix: Option<u64>,
    latest_version: Option<String>,
    notified_version: Option<String>,
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn should_check_now(last_checked_unix: Option<u64>, now_unix: u64) -> bool {
    match last_checked_unix {
        None => true,
        Some(prev) => now_unix.saturating_sub(prev) >= CHECK_INTERVAL_SECS,
    }
}

fn load_state(path: &Path) -> CheckState {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<CheckState>(&s).ok())
        .unwrap_or_default()
}

fn save_state(path: &Path, state: &CheckState) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(state) {
        let tmp = path.with_extension("tmp");
        if fs::write(&tmp, json).is_ok() {
            let _ = fs::rename(&tmp, path);
        }
    }
}

fn parse_version_key(raw: &str) -> (Vec<u64>, i32, u64) {
    let cleaned = raw.trim().trim_start_matches('v');
    let mut main_nums = Vec::new();
    let mut suffix_rank: i32 = 0; // <0 prerelease, 0 final, >0 post
    let mut suffix_num: u64 = 0;

    for part in cleaned.split('.') {
        if let Ok(num) = part.parse::<u64>() {
            main_nums.push(num);
        } else if let Some(rest) = part.strip_prefix("post") {
            suffix_rank = 1;
            suffix_num = rest.parse::<u64>().unwrap_or(0);
        } else if let Some(rest) = part.strip_prefix("dev") {
            suffix_rank = -3;
            suffix_num = rest.parse::<u64>().unwrap_or(0);
        } else if let Some(rest) = part.strip_prefix("rc") {
            suffix_rank = -1;
            suffix_num = rest.parse::<u64>().unwrap_or(0);
        } else {
            let digits: String = part.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(num) = digits.parse::<u64>() {
                main_nums.push(num);
            }
            break;
        }
    }
    (main_nums, suffix_rank, suffix_num)
}

pub fn is_newer_version(installed: &str, latest: &str) -> bool {
    let (inst_nums, inst_rank, inst_snum) = parse_version_key(installed);
    let (lat_nums, lat_rank, lat_snum) = parse_version_key(latest);
    if inst_nums.is_empty() || lat_nums.is_empty() {
        return false;
    }

    let max_len = inst_nums.len().max(lat_nums.len());
    for i in 0..max_len {
        let a = inst_nums.get(i).copied().unwrap_or(0);
        let b = lat_nums.get(i).copied().unwrap_or(0);
        if b != a {
            return b > a;
        }
    }
    if lat_rank != inst_rank {
        return lat_rank > inst_rank;
    }
    lat_snum > inst_snum
}

fn fetch_latest_pypi_version() -> Option<String> {
    let client = Client::builder().timeout(Duration::from_secs(6)).build().ok()?;
    let resp = client
        .get(PYPI_YTDLP_URL)
        .header("Accept", "application/json")
        .send()
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let json = resp.json::<Value>().ok()?;
    json.get("info")?
        .get("version")?
        .as_str()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn clear_outdated_state(menu_item: &MenuItem<Wry>) {
    let _ = menu_item.set_text(DEFAULT_UPDATE_MENU_LABEL);
    let path = ytdlp_check_stamp_path();
    let mut state = load_state(&path);
    state.notified_version = None;
    save_state(&path, &state);
}

pub fn spawn_ytdlp_outdated_check(
    app: AppHandle,
    mgr: Arc<HelperManager>,
    menu_item: MenuItem<Wry>,
) {
    thread::spawn(move || {
        thread::sleep(STARTUP_CHECK_DELAY);

        let installed = match mgr.installed_ytdlp_version() {
            Some(v) => v,
            None => return,
        };

        let stamp_path = ytdlp_check_stamp_path();
        let mut state = load_state(&stamp_path);
        let now = unix_now();

        if should_check_now(state.last_checked_unix, now) {
            if let Some(latest) = fetch_latest_pypi_version() {
                state.last_checked_unix = Some(now);
                state.latest_version = Some(latest);
                save_state(&stamp_path, &state);
            } else {
                mgr.push_log("Skipped yt-dlp update check (offline or unreachable).");
            }
        }

        let Some(latest) = state.latest_version.clone() else {
            return;
        };
        if !is_newer_version(&installed, &latest) {
            let _ = menu_item.set_text(DEFAULT_UPDATE_MENU_LABEL);
            return;
        }

        let _ = menu_item.set_text(format!("Update yt-dlp ({latest} available)"));

        if state.notified_version.as_deref() == Some(latest.as_str()) {
            return;
        }
        state.notified_version = Some(latest.clone());
        save_state(&stamp_path, &state);

        app.dialog()
            .message(format!(
                "A newer yt-dlp release ({latest}) is available (installed: {installed}).\n\n\
                 When no downloads are running, open the Downlodly tray menu and click \"Update yt-dlp\" to upgrade."
            ))
            .title("Downlodly — yt-dlp Update Available")
            .kind(MessageDialogKind::Info)
            .show(|_| {});
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rate_limit_waits_24_hours() {
        assert!(should_check_now(None, 1_000));
        assert!(!should_check_now(Some(1_000), 1_000 + CHECK_INTERVAL_SECS - 1));
        assert!(should_check_now(Some(1_000), 1_000 + CHECK_INTERVAL_SECS));
    }

    #[test]
    fn calver_comparison_handles_dates_and_suffixes() {
        assert!(is_newer_version("2026.12.06", "2026.12.20"));
        assert!(is_newer_version("2026.12.6", "2026.12.20"));
        assert!(is_newer_version("2026.12.20", "2027.01.01"));
        assert!(is_newer_version("2026.12.20", "2026.12.20.post1"));
        assert!(is_newer_version("2026.12.20.dev1", "2026.12.20"));
        assert!(!is_newer_version("2026.12.20", "2026.12.20"));
        assert!(!is_newer_version("2026.12.20", "2026.12.06"));
        assert!(!is_newer_version("unknown", "2026.12.20"));
    }
}
