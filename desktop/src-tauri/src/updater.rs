use crate::helper_manager::{ActiveDownloadState, HelperManager};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::UpdaterExt;

pub const PLACEHOLDER_PUBKEY: &str = "REPLACE_WITH_TAURI_SIGNING_PUBLIC_KEY";
const STARTUP_CHECK_DELAY: Duration = Duration::from_secs(5);
const MAX_NOTES_PREVIEW_CHARS: usize = 320;

pub struct UpdateCoordinator {
    busy: AtomicBool,
}

impl UpdateCoordinator {
    pub fn new() -> Self {
        Self {
            busy: AtomicBool::new(false),
        }
    }

    fn try_begin(&self) -> bool {
        self.busy
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    fn finish(&self) {
        self.busy.store(false, Ordering::SeqCst);
    }
}

impl Default for UpdateCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

fn configured_pubkey(app: &AppHandle) -> Option<String> {
    let plugins_val = serde_json::to_value(&app.config().plugins).ok()?;
    let updater_cfg = plugins_val.get("updater")?;
    let pubkey = updater_cfg.get("pubkey")?.as_str()?.trim();
    if pubkey.is_empty() || pubkey == PLACEHOLDER_PUBKEY {
        return None;
    }
    Some(pubkey.to_string())
}

fn truncate_notes(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut chars = trimmed.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{collected}...")
    } else {
        collected
    }
}

fn format_update_prompt(current_version: &str, new_version: &str, body: Option<&str>) -> String {
    let mut msg = format!(
        "Downlodly v{new_version} is available (you're on v{current_version}).\n\n\
         Click \"Update & Restart\" to download and install the update automatically. \
         Any active download will prevent restarting until it finishes."
    );
    if let Some(notes) = body {
        let preview = truncate_notes(notes, MAX_NOTES_PREVIEW_CHARS);
        if !preview.is_empty() {
            msg.push_str("\n\nWhat's new:\n");
            msg.push_str(&preview);
        }
    }
    msg
}

fn show_info(app: &AppHandle, title: &str, message: impl Into<String>) {
    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Info)
        .show(|_| {});
}

fn show_warning(app: &AppHandle, title: &str, message: impl Into<String>) {
    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .show(|_| {});
}

fn show_error(app: &AppHandle, title: &str, message: impl Into<String>) {
    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Error)
        .show(|_| {});
}

pub fn spawn_update_check<F>(
    app: AppHandle,
    mgr: Arc<HelperManager>,
    coordinator: Arc<UpdateCoordinator>,
    manual: bool,
    on_restore_helper: F,
) where
    F: Fn(AppHandle, Arc<HelperManager>) + Send + 'static,
{
    if !coordinator.try_begin() {
        if manual {
            show_info(
                &app,
                "Downlodly — Updates",
                "An update check is already running. Please wait a moment.",
            );
        }
        return;
    }

    thread::spawn(move || {
        let _guard = BusyGuard(Arc::clone(&coordinator));
        if !manual {
            thread::sleep(STARTUP_CHECK_DELAY);
        }

        if configured_pubkey(&app).is_none() {
            if manual {
                show_info(
                    &app,
                    "Downlodly — Updates",
                    "Automatic in-app updates aren't configured in this build yet.\n\n\
                     Add your Ed25519 public key to tauri.conf.json or download the latest installer from GitHub Releases.",
                );
            }
            return;
        }

        let current_version = app.package_info().version.to_string();
        let check_result = tauri::async_runtime::block_on(async {
            let updater = app.updater().map_err(|e| e.to_string())?;
            updater.check().await.map_err(|e| e.to_string())
        });

        let update = match check_result {
            Ok(Some(update)) => update,
            Ok(None) => {
                if manual {
                    show_info(
                        &app,
                        "Downlodly — Up to Date",
                        format!("You're on the latest version (v{current_version})."),
                    );
                }
                return;
            }
            Err(err) => {
                mgr.push_log(format!("Update check skipped: {err}"));
                if manual {
                    show_warning(
                        &app,
                        "Downlodly — Update Check Failed",
                        format!(
                            "Could not check for updates right now. Check your internet connection and try again.\n\nDetails: {err}"
                        ),
                    );
                }
                return;
            }
        };

        let new_version = update.version.clone();
        let prompt_body = format_update_prompt(&current_version, &new_version, update.body.as_deref());
        let accepted = app
            .dialog()
            .message(prompt_body)
            .title(format!("Downlodly v{new_version} Available"))
            .kind(MessageDialogKind::Info)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Update & Restart".to_string(),
                "Later".to_string(),
            ))
            .blocking_show();

        if !accepted {
            return;
        }

        if !ensure_idle_for_update(&app, &mgr, &new_version) {
            return;
        }

        mgr.push_log(format!("Downloading Downlodly v{new_version}..."));
        let download_result = tauri::async_runtime::block_on(async {
            update
                .download(|_chunk_len, _content_len| {}, || {})
                .await
                .map_err(|e| e.to_string())
        });

        let bytes = match download_result {
            Ok(b) => b,
            Err(err) => {
                mgr.push_log(format!("Update download failed: {err}"));
                show_error(
                    &app,
                    "Downlodly — Update Failed",
                    format!(
                        "Could not download Downlodly v{new_version}. Your current installation was not changed.\n\nDetails: {err}"
                    ),
                );
                return;
            }
        };

        // Re-check after download in case a download started while fetching the installer.
        if !ensure_idle_for_update(&app, &mgr, &new_version) {
            return;
        }

        mgr.push_log(format!("Stopping local helper before installing v{new_version}..."));
        mgr.stop();

        if let Err(err) = update.install(&bytes) {
            mgr.push_log(format!("Update install failed: {err}"));
            on_restore_helper(app.clone(), Arc::clone(&mgr));
            show_error(
                &app,
                "Downlodly — Update Failed",
                format!(
                    "Could not install Downlodly v{new_version}. Your previous helper has been restarted.\n\nDetails: {err}"
                ),
            );
            return;
        }

        mgr.push_log(format!("Installed Downlodly v{new_version}; restarting..."));
        app.restart();
    });
}

fn ensure_idle_for_update(app: &AppHandle, mgr: &HelperManager, new_version: &str) -> bool {
    match mgr.active_download_state() {
        ActiveDownloadState::Idle => true,
        ActiveDownloadState::Active(count) => {
            let label = if count == 1 {
                "1 download is".to_string()
            } else {
                format!("{count} downloads are")
            };
            show_warning(
                app,
                "Downlodly — Download in Progress",
                format!(
                    "{label} currently running. Wait for it to finish, then click \"Check for Updates\" in the tray menu to install v{new_version}."
                ),
            );
            false
        }
        ActiveDownloadState::Unknown => {
            show_warning(
                app,
                "Downlodly — Please Wait",
                format!(
                    "Could not verify whether a download is currently running. Wait a moment and click \"Check for Updates\" in the tray menu to install v{new_version}."
                ),
            );
            false
        }
    }
}

struct BusyGuard(Arc<UpdateCoordinator>);

impl Drop for BusyGuard {
    fn drop(&mut self) {
        self.0.finish();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_notes_handles_empty_short_and_long_strings() {
        assert_eq!(truncate_notes("   ", 20), "");
        assert_eq!(truncate_notes("Bug fixes", 20), "Bug fixes");
        let long = "a".repeat(30);
        assert_eq!(truncate_notes(&long, 10), "aaaaaaaaaa...");
    }

    #[test]
    fn format_update_prompt_includes_versions_and_notes() {
        let prompt = format_update_prompt("1.0.2", "1.1.0", Some("Faster remuxing"));
        assert!(prompt.contains("v1.1.0"));
        assert!(prompt.contains("v1.0.2"));
        assert!(prompt.contains("Faster remuxing"));
        assert!(prompt.contains("Update & Restart"));
    }
}
