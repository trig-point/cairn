//! A thin desktop window around the Harborwall web app, with a tray icon that watches this PC's connector.
#![windows_subsystem = "windows"]
mod connector;
mod policy;

use policy::{Action, Health, Watch};
use serde::Deserialize;
use std::{path::PathBuf, sync::{atomic::{AtomicUsize, Ordering}, mpsc::{channel, RecvTimeoutError, Sender}}, thread, time::{Duration, Instant}};
use tauri::{image::Image, menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem}, tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent}, webview::{NewWindowResponse, PermissionKind, PermissionResponse}, AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

const WINDOW: &str = "main";
const TRAY: &str = "tray";
/// How far a new window sits from the one it was opened from, in pixels.
const STEP: i32 = 48;
const CHECK_EVERY: Duration = Duration::from_secs(10);
const ICON: &[u8] = include_bytes!("../icons/32x32.png");
const GREEN: [u8; 3] = [46, 180, 90];
const AMBER: [u8; 3] = [240, 170, 30];
const RED: [u8; 3] = [225, 60, 60];
const GRAY: [u8; 3] = [140, 140, 140];

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Settings {
    address: tauri::Url,
    connector_task: String,
    connector_log: PathBuf,
    hotkey: String,
}

fn settings() -> Result<Settings, Box<dyn std::error::Error>> {
    let path = std::env::current_exe()?.with_file_name("shell.json");
    let text = std::fs::read_to_string(&path).map_err(|error| format!("{}: {error}", path.display()))?;
    Ok(serde_json::from_str(&text).map_err(|error| format!("{}: {error}", path.display()))?)
}

fn show(app: &AppHandle) {
    show_window(app, WINDOW);
}

fn show_window(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.unminimize();
        let _ = window.as_ref().show();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Hides the page too, or it goes on as if the person were looking at it and shows no notification.
fn hide(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW) {
        let _ = window.hide();
        let _ = window.as_ref().hide();
    }
}

fn toggle(app: &AppHandle) {
    let Some(window) = app.get_webview_window(WINDOW) else { return };
    if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) { hide(app) } else { show(app) }
}

fn open_in_browser(url: &tauri::Url) {
    use windows::{core::{w, HSTRING}, Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL}};
    if matches!(url.scheme(), "http" | "https") {
        unsafe { ShellExecuteW(None, w!("open"), &HSTRING::from(url.as_str()), None, None, SW_SHOWNORMAL); }
    }
}

/// A page can't show a window that is hidden in the tray, so its `window.focus()`, as a clicked notification calls it, opens this address instead.
const SHOW_ADDRESS: &str = "harborwall-shell:show";

fn focus_script() -> String {
    format!("if (window === window.top) window.focus = () => {{ window.location.href = '{SHOW_ADDRESS}'; }};")
}

fn describe(health: &Health) -> (String, [u8; 3]) {
    match health {
        Health::Working => ("Connector: running".into(), GREEN),
        Health::LogUnreadable => ("Connector: running, log unreadable".into(), AMBER),
        Health::Stopped => ("Connector: stopped, will restart".into(), AMBER),
        Health::GaveUp => ("Connector: keeps stopping".into(), RED),
        Health::SwitchedOff => ("Connector: switched off".into(), GRAY),
        Health::Unknown(reason) => (format!("Connector: can't check ({reason})"), RED),
    }
}

fn icon_with_dot(color: [u8; 3]) -> tauri::Result<Image<'static>> {
    let base = Image::from_bytes(ICON)?;
    let (width, height) = (base.width() as i32, base.height() as i32);
    let mut pixels = base.rgba().to_vec();
    let (radius, center_x, center_y) = (width * 7 / 32, width - width / 4, height - height / 4);
    for row in 0..height {
        for column in 0..width {
            let distance = (column - center_x).pow(2) + (row - center_y).pow(2);
            let at = ((row * width + column) * 4) as usize;
            if distance <= radius.pow(2) { pixels[at..at + 4].copy_from_slice(&[color[0], color[1], color[2], 255]); } else if distance <= (radius + 1).pow(2) { pixels[at..at + 4].copy_from_slice(&[20, 20, 20, 255]); }
        }
    }
    Ok(Image::new_owned(pixels, width as u32, height as u32))
}

fn watch_connector(app: AppHandle, settings: Settings, status: MenuItem<Wry>) -> Sender<()> {
    let (ask_restart, asked) = channel::<()>();
    thread::spawn(move || {
        let ready = connector::prepare_thread();
        let (began, mut watch, mut shown, mut problem) = (Instant::now(), Watch::default(), String::new(), None::<String>);
        loop {
            let seen = match &ready {
                Ok(()) => connector::observe(&settings.connector_task, &settings.connector_log),
                Err(error) => policy::Observation::Unreadable(error.message()),
            };
            let (health, action) = watch.check(began.elapsed().as_secs(), seen);
            if action == Action::Start {
                problem = connector::start(&settings.connector_task).err().map(|error| format!("Restart failed: {}", error.message()));
            } else if health == Health::Working {
                problem = None;
            }
            let (text, color) = match &problem { Some(text) => (text.clone(), RED), None => describe(&health) };
            if text != shown {
                let _ = status.set_text(&text);
                if let Some(tray) = app.tray_by_id(TRAY) {
                    let _ = tray.set_tooltip(Some(format!("Harborwall\n{text}").chars().take(120).collect::<String>()));
                    let _ = icon_with_dot(color).and_then(|icon| tray.set_icon(Some(icon)));
                }
                shown = text;
            }
            match asked.recv_timeout(CHECK_EVERY) {
                Ok(()) => {
                    let _ = status.set_text("Connector: restarting");
                    shown.clear();
                    problem = connector::restart(&settings.connector_task).err().map(|error| format!("Restart failed: {}", error.message()));
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    });
    ask_restart
}

/// One app window on a page of the web app. Its links to the web app open in more of them, and other links in the default browser.
fn open_page(app: &AppHandle, label: &str, page: tauri::Url, address: &tauri::Url) -> tauri::Result<WebviewWindow> {
    let (allowed, home) = (address.origin(), address.clone());
    let (navigating, opening) = ((app.clone(), label.to_owned()), (app.clone(), label.to_owned()));
    WebviewWindowBuilder::new(app, label, WebviewUrl::External(page))
        .title("Harborwall").inner_size(1400.0, 900.0)
        // Keeps HTML5 drag-and-drop working in WebView2 instead of Tauri intercepting drops.
        .disable_drag_drop_handler()
        .initialization_script(focus_script())
        .on_permission_request(move |webview, kind| match kind {
            PermissionKind::Notifications if webview.url().is_ok_and(|url| url.origin() == allowed) => PermissionResponse::Allow,
            _ => PermissionResponse::Default,
        })
        .on_navigation(move |url| {
            let wants_window = url.as_str() == SHOW_ADDRESS;
            if wants_window { show_window(&navigating.0, &navigating.1) }
            !wants_window
        })
        .on_new_window(move |url, _| {
            if url.origin() == home.origin() {
                let ((app, opener), home) = (opening.clone(), home.clone());
                // Building a window inside this callback would block the thread that has to build it.
                thread::spawn(move || if open_beside(&app, &opener, url.clone(), &home).is_err() { open_in_browser(&url) });
            } else {
                open_in_browser(&url);
            }
            NewWindowResponse::Deny
        })
        .build()
}

fn open_beside(app: &AppHandle, opener: &str, page: tauri::Url, address: &tauri::Url) -> tauri::Result<()> {
    static OPENED: AtomicUsize = AtomicUsize::new(0);
    let window = open_page(app, &format!("page-{}", OPENED.fetch_add(1, Ordering::Relaxed)), page, address)?;
    if let Some(opener) = app.get_webview_window(opener) {
        if !opener.is_maximized()? {
            let corner = opener.outer_position()?;
            window.set_size(opener.inner_size()?)?;
            window.set_position(tauri::PhysicalPosition::new(corner.x + STEP, corner.y + STEP))?;
        }
    }
    window.set_focus()
}

fn set_up(app: &mut tauri::App, settings: Settings) -> Result<(), Box<dyn std::error::Error>> {
    open_page(app.handle(), WINDOW, settings.address.clone(), &settings.address)?;
    let hotkey = app.global_shortcut().on_shortcut(settings.hotkey.as_str(), |app, _, event| if event.state() == ShortcutState::Pressed { toggle(app) });
    let open_text = if hotkey.is_ok() { format!("Open Harborwall ({})", settings.hotkey) } else { format!("Open Harborwall ({} is taken)", settings.hotkey) };
    let status = MenuItem::with_id(app, "status", "Connector: checking", false, None::<&str>)?;
    let at_login = CheckMenuItem::with_id(app, "at-login", "Start with Windows", true, app.autolaunch().is_enabled().unwrap_or(false), None::<&str>)?;
    let menu = Menu::with_items(app, &[
        &MenuItem::with_id(app, "open", open_text, true, None::<&str>)?,
        &MenuItem::with_id(app, "reload", "Reload page", true, None::<&str>)?,
        &PredefinedMenuItem::separator(app)?, &status,
        &MenuItem::with_id(app, "restart", "Restart connector", true, None::<&str>)?,
        &PredefinedMenuItem::separator(app)?, &at_login,
        &MenuItem::with_id(app, "restart-app", "Restart Harborwall", true, None::<&str>)?,
        &MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?,
    ])?;
    TrayIconBuilder::with_id(TRAY).icon(icon_with_dot(GRAY)?).tooltip("Harborwall").menu(&menu).show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event { show(tray.app_handle()) })
        .build(app)?;
    let ask_restart = watch_connector(app.handle().clone(), settings.clone(), status);
    app.on_menu_event(move |app, event| match event.id().as_ref() {
        "open" => show(app),
        "reload" => if let Some(window) = app.get_webview_window(WINDOW) { let _ = window.navigate(settings.address.clone()); show(app) },
        "restart" => { let _ = ask_restart.send(()); }
        "at-login" => {
            let launcher = app.autolaunch();
            let _ = if launcher.is_enabled().unwrap_or(false) { launcher.disable() } else { launcher.enable() };
            let _ = at_login.set_checked(launcher.is_enabled().unwrap_or(false));
        }
        "restart-app" => app.request_restart(),
        "quit" => app.exit(0),
        _ => {}
    });
    Ok(())
}

fn fail(message: &str) -> ! {
    use windows::{core::{w, HSTRING}, Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR}};
    unsafe { MessageBoxW(None, &HSTRING::from(message), w!("Harborwall can't start"), MB_ICONERROR); }
    std::process::exit(1)
}

fn main() {
    let settings = settings().unwrap_or_else(|error| fail(&error.to_string()));
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(tauri_plugin_window_state::Builder::default().with_state_flags(tauri_plugin_window_state::StateFlags::all() & !tauri_plugin_window_state::StateFlags::VISIBLE).with_filter(|label| label == WINDOW).build())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .on_window_event(|window, event| if let (WindowEvent::CloseRequested { api, .. }, WINDOW) = (event, window.label()) { api.prevent_close(); hide(window.app_handle()); })
        .setup(move |app| set_up(app, settings))
        .run(tauri::generate_context!());
    if let Err(error) = result { fail(&error.to_string()) }
}
