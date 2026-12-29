//! LVK Studio desktop foundation (Tauri v2).
//!
//! This build owns the window lifecycle (including a coordinated close that
//! lets pending settings writes finish), typed local settings, and the
//! development-only native routes: Native Core under Rust process
//! supervision, started only by an explicit user action, either with its
//! dummy camera or (experimental, Windows only) with the local webcam and
//! its MediaPipe face tracking helper. This process itself opens no camera.
//! It opens one network endpoint, on the loopback address only, and only for
//! a native session that the user started with the OBS output. Simulation
//! remains the default and is independent of it. On request it asks the
//! system to open one of two fixed local pages in the default browser.

mod commands;
mod lifecycle;
mod local_preview;
mod motion_bridge;
mod native_runtime;
mod navigation;
pub mod settings;

use tauri::webview::NewWindowResponse;
use tauri::{Manager, WebviewWindowBuilder};

const MAIN_WINDOW_LABEL: &str = "main";

pub fn run() {
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            commands::settings_load,
            commands::settings_save,
            commands::settings_reset,
            lifecycle::app_close_response,
            native_runtime::commands::native_runtime_start,
            native_runtime::commands::native_runtime_stop,
            native_runtime::commands::native_runtime_snapshot,
            local_preview::local_preview_open,
        ])
        .on_window_event(|window, event| {
            lifecycle::handle_window_event(window, event, MAIN_WINDOW_LABEL)
        })
        .setup(|app| {
            // A missing config directory is reported to the frontend through
            // the settings commands instead of aborting startup.
            let store = app
                .path()
                .app_config_dir()
                .map(settings::SettingsStore::new)
                .map_err(|error| error.to_string());
            app.manage(commands::SettingsState::new(store));
            app.manage(lifecycle::LifecycleState::default());
            app.manage(native_runtime::NativeRuntime::production());
            create_main_window(app)?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building LVK Studio");
    app.run(|handle, event| {
        // The main window closes only after the end of Native Core and of the
        // OBS output is confirmed (see `lifecycle`). Any other exit path still
        // raises the shutdown fence and makes a bounded attempt here. The
        // outcome cannot be reported any more because the process is exiting;
        // on Windows the Job's kill-on-close is the kernel backstop for an
        // unconfirmed end. The sockets of the output end with this process.
        if let tauri::RunEvent::Exit = event {
            if let Some(runtime) = handle.try_state::<native_runtime::NativeRuntime>() {
                let _outcome = runtime.shutdown();
            }
        }
    });
}

/// Builds the main window from `tauri.conf.json` (where it is declared with
/// `"create": false`) and attaches the navigation and new-window guards.
fn create_main_window(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN_WINDOW_LABEL)
        .cloned()
        .ok_or("main window configuration is missing")?;
    let dev_url = if tauri::is_dev() {
        app.config().build.dev_url.clone()
    } else {
        None
    };
    WebviewWindowBuilder::from_config(app.handle(), &config)?
        .on_navigation(move |url| navigation::is_allowed_navigation(url, dev_url.as_ref()))
        .on_new_window(|_url, _features| NewWindowResponse::Deny)
        .build()?;
    Ok(())
}
