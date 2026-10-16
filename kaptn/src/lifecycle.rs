//! Starting the daemon (`kaptn daemon`), and finding or starting it (`kaptn ensure`).
use crate::engine::St;
use crate::files::{read_json, read_state, write_atomic};
use crate::{agents, engine, layout, saved, settings, state_dir, DaemonInfo};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, AtomicU64};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::broadcast;

pub fn info_path() -> PathBuf {
    state_dir().join("daemon.json")
}

/// The daemon's info, if one answers.
pub fn running() -> Option<DaemonInfo> {
    let info: DaemonInfo = read_json(&info_path())?;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], info.port));
    std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(300)).ok()?;
    Some(info)
}

/// Prints the running daemon's info as JSON, starting the daemon first if needed.
pub fn ensure() -> anyhow::Result<()> {
    if let Some(info) = running() {
        println!("{}", serde_json::to_string(&info)?);
        return Ok(());
    }
    std::fs::create_dir_all(state_dir())?;
    let log = std::fs::File::create(state_dir().join("daemon.log"))?;
    let mut cmd = std::process::Command::new(daemon_copy()?);
    cmd.arg("daemon").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(log);
    detach(&mut cmd)?;
    for _ in 0..50 {
        std::thread::sleep(Duration::from_millis(100));
        if let Some(info) = running() {
            println!("{}", serde_json::to_string(&info)?);
            return Ok(());
        }
    }
    anyhow::bail!("daemon did not start; see {}", state_dir().join("daemon.log").display())
}

/// The daemon runs from its own copy of this binary (`<state>/bin/<stamp>/kaptn`), so rebuilding or
/// updating kaptn never hits "file in use" on Windows. The running daemon removes the other copies
/// (see `remove_old_copies`).
fn daemon_copy() -> anyhow::Result<PathBuf> {
    let bin = state_dir().join("bin");
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis();
    let dir = bin.join(stamp.to_string());
    std::fs::create_dir_all(&dir)?;
    let exe = std::env::current_exe()?;
    let copy = dir.join(exe.file_name().unwrap()); // keeps the name `kaptn`, so panes can run `kaptn …`
    std::fs::copy(&exe, &copy)?;
    Ok(copy)
}

/// Deletes the binary copies of earlier daemons (and of ones that lost a start race), never our own.
/// Only the daemon holding the lock does this: Windows lets a running exe be deleted, and the hooks
/// and panes of a running daemon call its copy.
fn remove_old_copies() {
    let mine = std::env::current_exe().ok().and_then(|e| e.parent().map(PathBuf::from));
    for d in std::fs::read_dir(state_dir().join("bin")).into_iter().flatten().flatten() {
        if Some(d.path()) != mine {
            let _ = std::fs::remove_dir_all(d.path());
        }
    }
}

/// Starts `cmd` so it outlives the caller (the app window, a terminal, a job object).
fn detach(cmd: &mut std::process::Command) -> anyhow::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use std::os::windows::process::CommandExt;
        unsafe extern "system" {
            fn SetHandleInformation(h: *mut std::ffi::c_void, mask: u32, flags: u32) -> i32;
        }
        // Windows hands every inheritable handle to the child. Without this the daemon
        // keeps our caller's stdout pipe open and `kaptn ensure | …` never sees EOF.
        for h in [std::io::stdin().as_raw_handle(), std::io::stdout().as_raw_handle(), std::io::stderr().as_raw_handle()] {
            unsafe { SetHandleInformation(h, 1 /* HANDLE_FLAG_INHERIT */, 0) };
        }
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x200;
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let flags = CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;
        // Breakaway fails when the parent's job forbids it; then run inside the job.
        if cmd.creation_flags(flags | CREATE_BREAKAWAY_FROM_JOB).spawn().is_ok() {
            return Ok(());
        }
        cmd.creation_flags(flags);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()?;
    Ok(())
}

/// 32 random bytes as hex: the daemon's token, a pane's.
pub fn secret() -> String {
    let mut raw = [0u8; 32];
    getrandom::fill(&mut raw).expect("the OS's random numbers");
    raw.iter().map(|b| format!("{b:02x}")).collect()
}

/// A state file read at startup; trouble reading it is logged (see `read_state`) and it starts empty.
fn startup_state<T: serde::de::DeserializeOwned>(path: &std::path::Path) -> Option<T> {
    read_state(path).unwrap_or_else(|e| {
        eprintln!("{e}");
        None
    })
}

#[tokio::main]
pub async fn daemon() -> anyhow::Result<()> {
    // One daemon per state dir, even when two `kaptn ensure` race to start one: the second can't
    // take the lock and leaves. Held (open) for the daemon's lifetime; the OS drops it on exit.
    std::fs::create_dir_all(state_dir())?;
    let lock = std::fs::File::create(state_dir().join("daemon.lock"))?;
    if lock.try_lock().is_err() {
        anyhow::bail!("a daemon is already running");
    }
    remove_old_copies();
    let token = secret();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let info = DaemonInfo { port: listener.local_addr()?.port(), token: token.clone(), pid: std::process::id() };

    let (save, asks) = std::sync::mpsc::sync_channel(1);
    let st = Arc::new(St {
        token,
        panes: Default::default(),
        next_id: AtomicU32::new(1),
        events: broadcast::channel(1024).0,
        next_conn: AtomicU64::new(1),
        layout: Mutex::new(layout::Current { layout: layout::Layout::fit(startup_state(&layout::path()), &[]), rev: 0 }),
        accounts: agents::Accounts::new(&state_dir()),
        settings: Mutex::new(startup_state(&settings::path()).unwrap_or_default()),
        save,
        writing: Mutex::new(()),
        held: Default::default(),
    });
    let s = st.clone();
    std::thread::spawn(move || saved::saver(s, asks));
    // Before the daemon is announced (daemon.json): a window connecting finds every pane back.
    saved::restore(&st);
    {
        // Back in shape over the panes that came back (a pane the layout lacked gets a tab).
        let alive: Vec<u32> = st.all_panes().iter().filter(|p| !p.login).map(|p| p.id).collect();
        let mut cur = st.layout.lock().unwrap();
        cur.layout = layout::Layout::fit(Some(cur.layout.clone()), &alive);
    }
    layout::persist(&st);
    write_atomic(&info_path(), &serde_json::to_vec(&info)?)?;
    eprintln!("kaptn daemon on 127.0.0.1:{}", info.port);
    let ticking = st.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            engine::tick(&ticking);
        }
    });
    axum::serve(listener, crate::server::router(st)).await?;
    drop(lock);
    Ok(())
}
