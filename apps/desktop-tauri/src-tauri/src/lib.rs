//! LVK Studio desktop foundation (Tauri v2).
//!
//! This build owns the window lifecycle (including a coordinated close that
//! lets pending settings writes finish) and typed local settings only. It
//! does not access cameras, start Native Core, open network endpoints, or
//! produce MotionFrames; the frontend's tracking is a labeled simulation.

mod commands;
mod lifecycle;
mod navigation;
pub mod settings;

use tauri::webview::NewWindowResponse;
use tauri::{Manager, WebviewWindowBuilder};

const MAIN_WINDOW_LABEL: &str = "main";

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            commands::settings_load,
            commands::settings_save,
            commands::settings_reset,
            lifecycle::app_close_response,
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
            create_main_window(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running LVK Studio");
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
