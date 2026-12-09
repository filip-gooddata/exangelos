//! Exangelos tray host: the tray icon, the panel window and the relay to the
//! daemon socket. It holds no logic; the panel talks to the daemon through
//! the relay.

pub mod relay;
pub mod sidecar;
pub mod socket;

#[cfg(target_os = "macos")]
mod homebrew_updates;
mod update_menu;

use std::process;
use std::sync::atomic::{AtomicU32, Ordering};
use std::thread;
use std::time::Duration;

use serde::Serialize;
use tauri::image::Image;
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{
    AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

use relay::{Relay, RelayEvent};

const PANEL: &str = "panel";
const PANEL_WIDTH: u32 = 500;
const PANEL_MAX_HEIGHT: u32 = 660;
const TRAY: &str = "main";
const CONNECTION_HEADER: &str = "exangelos-relay-connection";
const SMOKE_TIMEOUT: Duration = Duration::from_secs(15);
const DAEMON_START_DEADLINE: Duration = Duration::from_secs(30);

const ICON_QUIET: &[u8] = include_bytes!("../icons/tray-quiet.png");
const ICON_ATTENTION: &[u8] = include_bytes!("../icons/tray-attention.png");

struct Host {
    relay: Relay,
    smoke: bool,
    panel_height: AtomicU32,
}

#[tauri::command]
async fn relay_open(
    host: State<'_, Host>,
    events: Channel<InvokeResponseBody>,
) -> Result<u32, String> {
    let socket = socket::daemon_socket_path(|name| std::env::var(name).ok())?;
    host.relay
        .open(&socket, move |event| {
            let message = match event {
                RelayEvent::Data(bytes) => InvokeResponseBody::Raw(bytes),
                RelayEvent::Closed => InvokeResponseBody::Json(r#"{"type":"closed"}"#.into()),
                RelayEvent::Error(message) => InvokeResponseBody::Json(
                    serde_json::json!({ "type": "error", "message": message }).to_string(),
                ),
            };
            let _ = events.send(message);
        })
        .await
}

#[tauri::command]
async fn relay_write(host: State<'_, Host>, request: Request<'_>) -> Result<(), String> {
    let id = request
        .headers()
        .get(CONNECTION_HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u32>().ok())
        .ok_or_else(|| format!("missing or invalid {CONNECTION_HEADER} header"))?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("relay_write expects raw bytes as the body".into());
    };
    host.relay.write(id, bytes).await
}

#[tauri::command]
fn relay_close(host: State<'_, Host>, connection: u32) {
    host.relay.close(connection);
}

#[tauri::command]
fn tray_set_attention(app: AppHandle, needs_you: bool) -> Result<(), String> {
    let tray = app.tray_by_id(TRAY).ok_or("tray icon missing")?;
    let image = tray_image(if needs_you {
        ICON_ATTENTION
    } else {
        ICON_QUIET
    });
    tray.set_icon_with_as_template(Some(image), true)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn panel_set_height(
    window: WebviewWindow,
    host: State<'_, Host>,
    height: u32,
) -> Result<(), String> {
    let desired = height.clamp(1, PANEL_MAX_HEIGHT);
    host.panel_height.store(desired, Ordering::Relaxed);
    platform::set_panel_height(&window, desired)
}

#[derive(Serialize)]
struct HostInfo {
    smoke: bool,
    platform: &'static str,
    version: String,
}

#[tauri::command]
fn host_info(app: AppHandle, host: State<'_, Host>) -> HostInfo {
    HostInfo {
        smoke: host.smoke,
        version: app.package_info().version.to_string(),
        platform: if cfg!(target_os = "macos") {
            "macos"
        } else {
            "linux"
        },
    }
}

#[tauri::command]
fn host_smoke_report(app: AppHandle, host: State<'_, Host>, ok: bool, report: String) {
    if !host.smoke {
        return;
    }
    println!("SMOKE {}", report.replace(['\r', '\n'], " "));
    app.exit(if ok { 0 } else { 1 });
}

/// Exits the tray app; the daemon runs in its own process group and stays up.
#[tauri::command]
fn tray_quit(app: AppHandle) {
    if !update_menu::installing() {
        app.exit(0);
    }
}

fn start_daemon() {
    let socket = match socket::daemon_socket_path(|name| std::env::var(name).ok()) {
        Ok(socket) => socket,
        Err(message) => return eprintln!("the Exangelos daemon is not running: {message}"),
    };
    match sidecar::core_path()
        .and_then(|sidecar| sidecar::ensure_daemon(&socket, &sidecar, DAEMON_START_DEADLINE))
    {
        Ok(sidecar::Daemon::Answering) => {}
        Ok(sidecar::Daemon::Started) => eprintln!("started the Exangelos daemon service"),
        Err(message) => eprintln!("starting the Exangelos daemon failed: {message}"),
    }
}

fn make_debug_report() {
    thread::spawn(|| {
        let shown = sidecar::core_path()
            .and_then(|sidecar| sidecar::debug_report(&sidecar))
            .and_then(|archive| sidecar::reveal(&archive));
        if let Err(message) = shown {
            eprintln!("making a debug report failed: {message}");
        }
    });
}

fn tray_image(png: &[u8]) -> Image<'static> {
    Image::from_bytes(png).expect("bundled tray icon is a valid PNG")
}

pub fn run() {
    let smoke = std::env::args().any(|argument| argument == "--smoke");
    if smoke {
        thread::spawn(|| {
            thread::sleep(SMOKE_TIMEOUT);
            eprintln!(
                "SMOKE timeout: no report within {} s",
                SMOKE_TIMEOUT.as_secs()
            );
            process::exit(1);
        });
    }

    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_nspanel::init());

    builder
        .manage(Host {
            relay: Relay::default(),
            smoke,
            panel_height: AtomicU32::new(PANEL_MAX_HEIGHT),
        })
        .invoke_handler(tauri::generate_handler![
            relay_open,
            relay_write,
            relay_close,
            tray_set_attention,
            panel_set_height,
            host_info,
            host_smoke_report,
            tray_quit
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let window = build_panel(app.handle())?;
            platform::prepare_panel(&window)?;
            build_tray(app.handle())?;
            start_daemon();
            update_menu::started(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the panel hides it; only Quit ends the app.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running the Exangelos tray");
}

fn build_panel(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let builder = WebviewWindowBuilder::new(app, PANEL, WebviewUrl::App("index.html".into()))
        .title("Exangelos")
        .inner_size(f64::from(PANEL_WIDTH), f64::from(PANEL_MAX_HEIGHT))
        .resizable(false)
        .visible(false);
    #[cfg(target_os = "macos")]
    let builder = builder.decorations(false).skip_taskbar(true);
    builder.build()
}

fn build_tray(app: &AppHandle) -> tauri::Result<TrayIcon> {
    let open = MenuItem::with_id(app, "open", "Open Exangelos", true, None::<&str>)?;
    let report = MenuItem::with_id(app, "report", "Create Debug Report", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_accelerator = cfg!(target_os = "macos").then_some("Cmd+Q");
    let quit = MenuItem::with_id(app, "quit", "Quit Exangelos", true, quit_accelerator)?;
    let menu = Menu::with_items(app, &[&open, &report, &separator])?;
    if !app.state::<Host>().smoke {
        update_menu::build(app, &menu)?;
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }
    menu.append(&quit)?;
    TrayIconBuilder::with_id(TRAY)
        .icon(tray_image(ICON_QUIET))
        .icon_as_template(true)
        .tooltip("Exangelos")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => platform::show_panel(app, None),
            "report" => make_debug_report(),
            "quit" => tray_quit(app.clone()),
            id => update_menu::on_event(app, id),
        })
        .on_tray_icon_event(platform::tray_event)
        .build(app)
}

#[cfg(target_os = "macos")]
#[allow(clippy::unused_unit)] // panel_event! requires the `-> ()`
mod platform {
    use tauri::tray::TrayIcon;
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
    use tauri::{AppHandle, LogicalPosition, Manager, Position, Rect, Size, WebviewWindow};
    use tauri_nspanel::{
        tauri_panel, CollectionBehavior, ManagerExt, PanelLevel, StyleMask, WebviewWindowExt,
    };

    use super::{Host, Ordering, PANEL, PANEL_WIDTH};

    tauri_panel! {
        panel!(DropdownPanel {
            config: {
                can_become_key_window: true,
                is_floating_panel: true
            }
        })

        panel_event!(DropdownPanelEvents {
            window_did_resign_key(notification: &NSNotification) -> ()
        })
    }

    pub fn prepare_panel(window: &WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
        let panel = window.to_panel::<DropdownPanel>()?;
        panel.set_level(PanelLevel::Status.value());
        panel.set_collection_behavior(
            CollectionBehavior::new()
                .can_join_all_spaces()
                .stationary()
                .full_screen_auxiliary()
                .value(),
        );
        // A non-activating panel takes key focus without activating the app,
        // so it can open over a fullscreen app.
        panel.add_style_mask(StyleMask::empty().nonactivating_panel().value())?;

        let events = DropdownPanelEvents::new();
        let weak = std::sync::Arc::downgrade(&panel);
        events.window_did_resign_key(move |_| {
            if let Some(panel) = weak.upgrade() {
                panel.hide();
            }
        });
        panel.set_event_handler(Some(events.as_ref()));
        Ok(())
    }

    fn fit_panel(native: &tauri_nspanel::NSPanel, desired: u32) {
        let mut frame = native.frame();
        let top = frame.origin.y + frame.size.height;
        let height = native.screen().map_or(f64::from(desired), |screen| {
            let usable = screen.visibleFrame();
            let available = (top - usable.origin.y).min(usable.size.height).max(1.0);
            available.min(f64::from(desired))
        });
        if frame.size.height != height {
            frame.origin.y = top - height;
            frame.size.height = height;
            native.setFrame_display(frame, native.isVisible());
        }
    }

    pub fn set_panel_height(window: &WebviewWindow, height: u32) -> Result<(), String> {
        let app = window.app_handle();
        let panel = app.get_webview_panel(PANEL).map_err(|_| "panel missing")?;
        app.run_on_main_thread(move || fit_panel(panel.as_panel(), height))
            .map_err(|error| error.to_string())
    }

    pub fn tray_event(tray: &TrayIcon, event: TrayIconEvent) {
        let app = tray.app_handle();
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            rect,
            ..
        } = event
        {
            match app.get_webview_panel(PANEL) {
                Ok(panel) if panel.is_visible() => panel.hide(),
                _ => show_panel(app, logical_tray_rect(tray, rect)),
            }
        }
    }

    /// Shows the panel under the tray icon.
    pub fn show_panel(app: &AppHandle, anchor: Option<Rect>) {
        let Ok(panel) = app.get_webview_panel(PANEL) else {
            return;
        };
        // `panel.to_window()` would turn the panel back into a plain window,
        // so the window comes from the manager.
        let anchor = anchor.or_else(|| {
            let tray = app.tray_by_id(super::TRAY)?;
            logical_tray_rect(&tray, tray.rect().ok()??)
        });
        if let (Some(rect), Some(window)) = (anchor, app.get_webview_window(PANEL)) {
            if let Some(position) = dropdown_position(&window, rect) {
                let _ = window.set_position(position);
            }
        }
        fit_panel(
            panel.as_panel(),
            app.state::<Host>().panel_height.load(Ordering::Relaxed),
        );
        panel.show_and_make_key();
    }

    /// The tray rect is physical at the scale of the screen holding the tray
    /// icon, which may differ from the panel's screen. Converting it with
    /// that screen's own scale gives logical points, which AppKit shares
    /// across screens.
    fn logical_tray_rect(tray: &TrayIcon, rect: Rect) -> Option<Rect> {
        if let (Position::Logical(_), Size::Logical(_)) = (rect.position, rect.size) {
            return Some(rect);
        }
        let scale = tray
            .with_inner_tray_icon(|inner| {
                let mtm = tauri_nspanel::objc2::MainThreadMarker::new()?;
                let window = inner.ns_status_item()?.button(mtm)?.window()?;
                Some(window.backingScaleFactor())
            })
            .ok()??;
        Some(Rect {
            position: Position::Logical(rect.position.to_logical(scale)),
            size: Size::Logical(rect.size.to_logical(scale)),
        })
    }

    fn dropdown_position(window: &WebviewWindow, rect: Rect) -> Option<LogicalPosition<f64>> {
        let (Position::Logical(icon_position), Size::Logical(icon_size)) =
            (rect.position, rect.size)
        else {
            return None;
        };
        let width = f64::from(PANEL_WIDTH);
        let icon_center = icon_position.x + icon_size.width / 2.0;
        let centered = icon_center - width / 2.0;
        let x = window
            .monitor_from_point(icon_center, icon_position.y + icon_size.height / 2.0)
            .ok()
            .flatten()
            .map_or(centered, |monitor| {
                let area = monitor.work_area();
                let scale = monitor.scale_factor();
                let left = area.position.to_logical::<f64>(scale).x;
                let available_width = area.size.to_logical::<f64>(scale).width;
                centered.clamp(left, left + (available_width - width).max(0.0))
            });
        Some(LogicalPosition::new(x, icon_position.y + icon_size.height))
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use tauri::tray::{TrayIcon, TrayIconEvent};
    use tauri::{AppHandle, LogicalSize, Manager, Rect, WebviewWindow};

    use super::{PANEL, PANEL_WIDTH};

    pub fn prepare_panel(_window: &WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
        Ok(())
    }

    pub fn set_panel_height(window: &WebviewWindow, height: u32) -> Result<(), String> {
        window
            .set_size(LogicalSize::new(PANEL_WIDTH, height))
            .map_err(|error| error.to_string())
    }

    /// AppIndicator delivers no click events; the menu opens the panel.
    pub fn tray_event(_tray: &TrayIcon, _event: TrayIconEvent) {}

    pub fn show_panel(app: &AppHandle, _anchor: Option<Rect>) {
        if let Some(window) = app.get_webview_window(PANEL) {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }
}
