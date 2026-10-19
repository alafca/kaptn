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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // Installed, one window: opening kaptn again (the icon, `kaptn`) brings it forward. Not in
    // development, where it would hand over to the installed kaptn's window.
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        use tauri::Manager;
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
    }));
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .invoke_handler(tauri::generate_handler![daemon_info, restart_daemon])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
