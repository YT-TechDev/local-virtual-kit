fn main() {
    // Declaring the app commands here makes Tauri generate one permission per
    // command (`allow-settings-load`, ...). A command is then callable only
    // when a capability grants its permission explicitly.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "settings_load",
            "settings_save",
            "settings_reset",
            "app_close_response",
            "native_runtime_start",
            "native_runtime_stop",
            "native_runtime_snapshot",
            "local_preview_open",
        ]),
    ))
    .expect("failed to run tauri-build");
}
