const COMMANDS: &[&str] = &[
    "relay_open",
    "relay_write",
    "relay_close",
    "tray_set_attention",
    "panel_set_height",
    "host_info",
    "host_smoke_report",
    "tray_quit",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("tauri build script failed");
}
