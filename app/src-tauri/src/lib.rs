/// Starts the daemon if needed (via `kaptn ensure`, shipped next to this binary) and returns
/// `{port, token, pid, stale}` for the UI's WebSocket.
#[tauri::command]
async fn daemon_info() -> Result<serde_json::Value, String> {
    serde_json::from_slice(&kaptn("ensure")?).map_err(|e| e.to_string())
}

/// Ends the daemon (`kaptn restart`) for the window to reconnect to this build's; panes come back.
#[tauri::command]
async fn restart_daemon() -> Result<(), String> {
    kaptn("restart").map(|_| ())
}

/// Runs `kaptn <arg>` and returns its output.
fn kaptn(arg: &str) -> Result<Vec<u8>, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let kaptn = exe.with_file_name(format!("kaptn{}", std::env::consts::EXE_SUFFIX));
    let mut cmd = std::process::Command::new(&kaptn);
    cmd.arg(arg);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000); // CREATE_NO_WINDOW
    // A development window gets a daemon and state of its own, away from the installed kaptn's.
    #[cfg(debug_assertions)]
    cmd.env("KAPTN_DEV", "1");
    let out = cmd.output().map_err(|e| format!("{}: {e}", kaptn.display()))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).into());
    }
    Ok(out.stdout)
}

/// The window, shown and in front (from the tray, or kaptn opened again).
fn bring_back(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        page_shown(&w, true);
        let _ = w.set_focus();
    }
}

/// Tells the page whether it's seen. Hiding or minimising the window doesn't (WebView2 hears of it
/// only from its host): without this, a page in the tray runs as if on screen, its animations,
/// timers and link scans at full rate. Hidden, it's throttled; its events still come (notifications).
fn page_shown(w: &tauri::WebviewWindow, shown: bool) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static HIDDEN: AtomicBool = AtomicBool::new(false);
    // Only on a change: a resize says it's shown many times, and taking the keyboard each time would
    // pull it from wherever it is. Back from hidden, the page gets the keyboard again.
    if HIDDEN.swap(!shown, Ordering::Relaxed) == shown {
        let page: &tauri::Webview = w.as_ref();
        let _ = if shown { page.show().and_then(|()| page.set_focus()) } else { page.hide() };
    }
}

/// kaptn's icon in the tray (Windows' hidden icons, macOS' menu bar, a Linux panel): a click
/// brings the window back; its menu opens it or quits.
fn tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    let open = MenuItem::with_id(app, "open", "Open kaptn", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let mut tray = TrayIconBuilder::new()
        .tooltip(&app.package_info().name)
        .menu(&Menu::with_items(app, &[&open, &quit])?)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, e| match e.id.as_ref() {
            "open" => bring_back(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|t, e| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                bring_back(t.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // Installed, one window: opening kaptn again (the icon, `kaptn`) brings it forward. Not in
    // development, where it would hand over to the installed kaptn's window.
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| bring_back(app)));
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .invoke_handler(tauri::generate_handler![daemon_info, restart_daemon])
        .setup(|app| Ok(tray(app)?))
        // Closing the window hides it: kaptn stays in the tray (its notifications go on); the
        // tray's Quit ends it.
        .on_window_event(|w, e| {
            use tauri::Manager;
            let Some(page) = w.get_webview_window(w.label()) else { return };
            match e {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    page_shown(&page, false);
                    let _ = w.hide();
                }
                // Minimised, or back from it (a resize either way).
                tauri::WindowEvent::Resized(_) => page_shown(&page, !w.is_minimized().unwrap_or(false)),
                _ => {}
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
