/// Starts the daemon if needed (via `kaptn ensure`, shipped next to this binary) and returns
/// `{port, token, pid}` for the UI's WebSocket.
#[tauri::command]
async fn daemon_info() -> Result<serde_json::Value, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let kaptn = exe.with_file_name(format!("kaptn{}", std::env::consts::EXE_SUFFIX));
    let mut cmd = std::process::Command::new(&kaptn);
    cmd.arg("ensure");
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000); // CREATE_NO_WINDOW
    let out = cmd.output().map_err(|e| format!("{}: {e}", kaptn.display()))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).into());
    }
    serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .invoke_handler(tauri::generate_handler![daemon_info])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
