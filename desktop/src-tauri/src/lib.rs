mod config;
mod helper_manager;
mod updater;
mod ytdlp_check;

use crate::config::downloads_dir;
use crate::helper_manager::{ActiveDownloadState, HelperManager, SetupSnapshot};
use crate::updater::{spawn_update_check, UpdateCoordinator};
use crate::ytdlp_check::{clear_outdated_state, spawn_ytdlp_outdated_check, DEFAULT_UPDATE_MENU_LABEL};
use std::fs;
use std::sync::Arc;
use std::thread;
use tauri::menu::{CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder, PredefinedMenuItem};
use tauri::path::BaseDirectory;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as AutostartManagerExt};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn open_downloads_dir(app: &AppHandle) {
    let target = downloads_dir();
    let _ = fs::create_dir_all(&target);
    if let Err(err) = app
        .opener()
        .open_path(target.to_string_lossy().to_string(), None::<&str>)
    {
        app.dialog()
            .message(format!("Could not open Downloads folder: {err}"))
            .title("Downlodly")
            .kind(MessageDialogKind::Error)
            .show(|_| {});
    }
}

fn spawn_bootstrap(app: AppHandle, mgr: Arc<HelperManager>) {
    if !mgr.try_begin_start() {
        return;
    }

    let ui_dir = app.path().resolve("ui", BaseDirectory::Resource).ok();
    let wheels_dir = app.path().resolve("wheels", BaseDirectory::Resource).ok();

    thread::spawn(move || {
        let emit_app = app.clone();
        let result = mgr.ensure_started(ui_dir.as_deref(), wheels_dir.as_deref(), move |snap| {
            let _ = emit_app.emit("setup-state", snap);
        });
        mgr.finish_start();

        if let Ok(Some(target_url)) = result {
            if let Ok(parsed) = url::Url::parse(&target_url) {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.navigate(parsed);
                }
            }
        }
    });
}

#[tauri::command]
fn get_setup_state(state: tauri::State<'_, Arc<HelperManager>>) -> SetupSnapshot {
    state.snapshot()
}

#[tauri::command]
fn retry_setup(app: AppHandle, state: tauri::State<'_, Arc<HelperManager>>) {
    spawn_bootstrap(app, Arc::clone(state.inner()));
}

#[tauri::command]
fn continue_without_ffmpeg(app: AppHandle, state: tauri::State<'_, Arc<HelperManager>>) {
    state.allow_missing_ffmpeg();
    spawn_bootstrap(app, Arc::clone(state.inner()));
}

#[tauri::command]
fn open_downloads_folder(app: AppHandle) {
    open_downloads_dir(&app);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let helper_manager = Arc::new(HelperManager::new());
    let update_coordinator = Arc::new(UpdateCoordinator::new());
    let helper_for_exit = Arc::clone(&helper_manager);
    let helper_for_close = Arc::clone(&helper_manager);

    let app = tauri::Builder::default()
        // Register single-instance FIRST so clicking the icon or `downlodly://start`
        // focuses the existing window instead of spawning a duplicate server.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            focus_main_window(app);
        }))
        .plugin(tauri_plugin_deep_link::init())
        // Opt-in only: NEVER enable autostart automatically on startup.
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Arc::clone(&helper_manager))
        .manage(Arc::clone(&update_coordinator))
        .invoke_handler(tauri::generate_handler![
            get_setup_state,
            retry_setup,
            continue_without_ffmpeg,
            open_downloads_folder
        ])
        .on_window_event(move |_window, event| {
            if let WindowEvent::CloseRequested { .. } = event {
                helper_for_close.stop();
            }
        })
        .setup(move |app| {
            #[cfg(any(windows, target_os = "linux"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let _ = app.deep_link().register_all();
            }

            let autostart_checked = app.autolaunch().is_enabled().unwrap_or(false);

            let open_item = MenuItemBuilder::with_id("open", "Open Downlodly").build(app)?;
            let downloads_item =
                MenuItemBuilder::with_id("downloads", "Open Downloads Folder").build(app)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let check_updates_item =
                MenuItemBuilder::with_id("check_updates", "Check for Updates").build(app)?;
            let update_item =
                MenuItemBuilder::with_id("update_ytdlp", DEFAULT_UPDATE_MENU_LABEL).build(app)?;
            let autostart_item = CheckMenuItemBuilder::with_id("autostart", "Launch at Login")
                .checked(autostart_checked)
                .build(app)?;
            let restart_item = MenuItemBuilder::with_id("restart", "Restart Helper").build(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItemBuilder::with_id("quit", "Quit").build(app)?;

            let tray_menu = MenuBuilder::new(app)
                .items(&[
                    &open_item,
                    &downloads_item,
                    &sep1,
                    &check_updates_item,
                    &update_item,
                    &autostart_item,
                    &restart_item,
                    &sep2,
                    &quit_item,
                ])
                .build()?;

            let mgr_menu = Arc::clone(&helper_manager);
            let updater_menu = Arc::clone(&update_coordinator);
            let autostart_toggle_item = autostart_item.clone();
            let update_ytdlp_menu_item = update_item.clone();
            let update_ytdlp_bg_item = update_item.clone();

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&tray_menu)
                .tooltip("Downlodly")
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        focus_main_window(tray.app_handle());
                    }
                })
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "open" => focus_main_window(app),
                    "downloads" => open_downloads_dir(app),
                    "check_updates" => {
                        spawn_update_check(
                            app.clone(),
                            Arc::clone(&mgr_menu),
                            Arc::clone(&updater_menu),
                            true,
                            spawn_bootstrap,
                        );
                    }
                    "update_ytdlp" => {
                        let app_handle = app.clone();
                        let mgr = Arc::clone(&mgr_menu);
                        let item_handle = update_ytdlp_menu_item.clone();
                        thread::spawn(move || {
                            match mgr.active_download_state() {
                                ActiveDownloadState::Active(count) => {
                                    app_handle
                                        .dialog()
                                        .message(format!(
                                            "{count} download(s) currently running. Wait until downloads finish before updating yt-dlp."
                                        ))
                                        .title("Downlodly — Download in Progress")
                                        .kind(MessageDialogKind::Warning)
                                        .show(|_| {});
                                    return;
                                }
                                ActiveDownloadState::Unknown => {
                                    app_handle
                                        .dialog()
                                        .message("Could not verify whether a download is running. Wait a moment and try again.")
                                        .title("Downlodly — Please Wait")
                                        .kind(MessageDialogKind::Warning)
                                        .show(|_| {});
                                    return;
                                }
                                ActiveDownloadState::Idle => {}
                            }
                            match mgr.update_ytdlp() {
                                Ok(msg) => {
                                    clear_outdated_state(&item_handle);
                                    app_handle
                                        .dialog()
                                        .message(msg)
                                        .title("Downlodly — Update Complete")
                                        .kind(MessageDialogKind::Info)
                                        .show(|_| {});
                                }
                                Err(err) => {
                                    app_handle
                                        .dialog()
                                        .message(err)
                                        .title("Downlodly — Update Failed")
                                        .kind(MessageDialogKind::Error)
                                        .show(|_| {});
                                }
                            }
                        });
                    }
                    "autostart" => {
                        let manager = app.autolaunch();
                        let currently_enabled = manager.is_enabled().unwrap_or(false);
                        let res = if currently_enabled {
                            manager.disable()
                        } else {
                            manager.enable()
                        };
                        match res {
                            Ok(()) => {
                                let _ = autostart_toggle_item.set_checked(!currently_enabled);
                            }
                            Err(err) => {
                                app.dialog()
                                    .message(format!("Could not change Launch at Login: {err}"))
                                    .title("Downlodly")
                                    .kind(MessageDialogKind::Error)
                                    .show(|_| {});
                            }
                        }
                    }
                    "restart" => {
                        let app_handle = app.clone();
                        let mgr = Arc::clone(&mgr_menu);
                        thread::spawn(move || {
                            match mgr.active_download_state() {
                                ActiveDownloadState::Active(count) => {
                                    app_handle
                                        .dialog()
                                        .message(format!(
                                            "{count} download(s) currently running. Wait for them to finish before restarting the helper."
                                        ))
                                        .title("Downlodly — Download in Progress")
                                        .kind(MessageDialogKind::Warning)
                                        .show(|_| {});
                                    return;
                                }
                                ActiveDownloadState::Unknown => {
                                    let proceed = app_handle
                                        .dialog()
                                        .message("Could not verify whether a download is running. Restart the helper anyway?")
                                        .title("Downlodly — Restart Helper")
                                        .kind(MessageDialogKind::Warning)
                                        .buttons(MessageDialogButtons::OkCancelCustom(
                                            "Restart".to_string(),
                                            "Cancel".to_string(),
                                        ))
                                        .blocking_show();
                                    if !proceed {
                                        return;
                                    }
                                }
                                ActiveDownloadState::Idle => {}
                            }
                            mgr.stop();
                            spawn_bootstrap(app_handle, mgr);
                        });
                    }
                    "quit" => {
                        mgr_menu.stop();
                        app.exit(0);
                    }
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            tray_builder.build(app)?;

            let app_for_action = app.handle().clone();
            let mgr_for_action = Arc::clone(&helper_manager);
            let updater_for_action = Arc::clone(&update_coordinator);
            helper_manager.set_action_handler(move |action| {
                if action == crate::helper_manager::ACTION_CHECK_UPDATES {
                    spawn_update_check(
                        app_for_action.clone(),
                        Arc::clone(&mgr_for_action),
                        Arc::clone(&updater_for_action),
                        true,
                        spawn_bootstrap,
                    );
                }
            });

            spawn_bootstrap(app.handle().clone(), Arc::clone(&helper_manager));
            spawn_update_check(
                app.handle().clone(),
                Arc::clone(&helper_manager),
                Arc::clone(&update_coordinator),
                false,
                spawn_bootstrap,
            );
            spawn_ytdlp_outdated_check(
                app.handle().clone(),
                Arc::clone(&helper_manager),
                update_ytdlp_bg_item,
            );
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Downlodly Desktop");

    app.run(move |_app_handle, event| match event {
        RunEvent::ExitRequested { .. } | RunEvent::Exit => {
            helper_for_exit.stop();
        }
        _ => {}
    });
}
