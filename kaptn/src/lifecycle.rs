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

/// How big the daemon's log grows before its older half goes.
const LOG_MAX: u64 = 1 << 20;

/// The daemon's log, opened to add to: what happened before a restart (a pane that ended, say) is
/// what one looks for after it. Past `LOG_MAX`, it keeps its newer half, from a line's start.
fn log_file(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    if std::fs::metadata(path).is_ok_and(|m| m.len() > LOG_MAX) {
        let all = std::fs::read(path)?;
        let from = all.len() - (LOG_MAX / 2) as usize;
        let from = all[from..].iter().position(|&b| b == b'\n').map_or(from, |i| from + i + 1);
        write_atomic(path, &all[from..])?;
    }
    std::fs::OpenOptions::new().create(true).append(true).open(path)
}

/// The daemon's info, if one answers.
pub fn running() -> Option<DaemonInfo> {
    let info: DaemonInfo = read_json(&info_path())?;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], info.port));
    std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(300)).ok()?;
    Some(info)
}

/// Prints the running daemon's info as JSON, starting the daemon first if needed. `stale`: it runs
/// another build than this one (kaptn was updated since it started).
pub fn ensure() -> anyhow::Result<()> {
    let print = |info: &DaemonInfo| -> anyhow::Result<()> {
        let mut v = serde_json::to_value(info)?;
        v["stale"] = (info.version != crate::BUILD).into();
        println!("{v}");
        Ok(())
    };
    if let Some(info) = running() {
        return print(&info);
    }
    std::fs::create_dir_all(state_dir())?;
    let log = log_file(&state_dir().join("daemon.log"))?;
    let mut cmd = std::process::Command::new(daemon_copy()?);
    cmd.arg("daemon").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(log);
    let mut daemon = detach(&mut cmd)?;
    // Bringing many panes back can take a while, and it comes before the daemon answers: wait as long
    // as it's alive (up to a minute), not a fixed few seconds.
    // Once it has left (another daemon won a start race, or it failed), 2 more seconds for the winner.
    let mut left_for = 0;
    for _ in 0..600 {
        std::thread::sleep(Duration::from_millis(100));
        if let Some(info) = running() {
            return print(&info);
        }
        if daemon.try_wait()?.is_some() {
            left_for += 1;
            if left_for > 20 {
                break;
            }
        }
    }
    anyhow::bail!("daemon did not start; see {}", state_dir().join("daemon.log").display())
}

/// `kaptn` alone: opens the window (the app installed beside this binary). A second window focuses
/// the first (the app is single-instance).
pub fn open_window() -> anyhow::Result<()> {
    let exe = std::env::current_exe()?;
    let app = exe.with_file_name(format!("kaptn-app{}", std::env::consts::EXE_SUFFIX));
    if !app.exists() {
        anyhow::bail!("no kaptn app beside {}: run `kaptn pane help` for the CLI", exe.display());
    }
    detach(&mut std::process::Command::new(app))?;
    Ok(())
}

/// Ends the daemon to start a newer build: its panes stay saved and come back with the next daemon,
/// agents in their conversations (as after a reboot). Answered first, then the process ends.
pub fn restart() {
    ENDING.store(true, std::sync::atomic::Ordering::Relaxed);
    eprintln!("restarting: panes stay saved");
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_millis(300));
        std::process::exit(0);
    });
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
fn detach(cmd: &mut std::process::Command) -> anyhow::Result<std::process::Child> {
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
        if let Ok(child) = cmd.creation_flags(flags | CREATE_BREAKAWAY_FROM_JOB).spawn() {
            return Ok(child);
        }
        cmd.creation_flags(flags);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    Ok(cmd.spawn()?)
}

/// 32 random bytes as hex: the daemon's token, a pane's.
pub fn secret() -> String {
    let mut raw = [0u8; 32];
    getrandom::fill(&mut raw).expect("the OS's random numbers");
    raw.iter().map(|b| format!("{b:02x}")).collect()
}

/// Windows is logging off or shutting down (see `watch_for_the_end`): panes ending now are being
/// killed with it, not closed, so they stay saved.
static ENDING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn ending() -> bool {
    ENDING.load(std::sync::atomic::Ordering::Relaxed)
}

/// Listens for the session ending. Windows asks every top-level window first (WM_QUERYENDSESSION),
/// before it closes programs, so a hidden one hears it in time. (A console handler wouldn't: Windows
/// skips them in a process that loads user32, as this one does through its dependencies.)
// ponytail: Windows only; elsewhere the exit grace in saved.rs covers a shutdown.
#[cfg(windows)]
fn watch_for_the_end() {
    use std::ffi::c_void;
    type Wnd = *mut c_void;
    #[repr(C)]
    struct WndClass {
        style: u32,
        proc_: unsafe extern "system" fn(Wnd, u32, usize, isize) -> isize,
        cls_extra: i32,
        wnd_extra: i32,
        instance: *mut c_void,
        icon: *mut c_void,
        cursor: *mut c_void,
        background: *mut c_void,
        menu: *const u16,
        class: *const u16,
    }
    #[link(name = "user32")]
    unsafe extern "system" {
        fn RegisterClassW(c: *const WndClass) -> u16;
        #[allow(clippy::too_many_arguments)]
        fn CreateWindowExW(ex: u32, class: *const u16, name: *const u16, style: u32, x: i32, y: i32, w: i32, h: i32, parent: Wnd, menu: *mut c_void, inst: *mut c_void, param: *mut c_void) -> Wnd;
        fn GetMessageW(msg: *mut c_void, w: Wnd, min: u32, max: u32) -> i32;
        fn DispatchMessageW(msg: *const c_void) -> isize;
        fn DefWindowProcW(w: Wnd, msg: u32, wp: usize, lp: isize) -> isize;
    }
    unsafe extern "system" fn on_message(w: Wnd, msg: u32, wp: usize, lp: isize) -> isize {
        const WM_QUERYENDSESSION: u32 = 0x11;
        const WM_ENDSESSION: u32 = 0x16;
        if msg == WM_QUERYENDSESSION || (msg == WM_ENDSESSION && wp != 0) {
            if !ENDING.swap(true, std::sync::atomic::Ordering::Relaxed) {
                eprintln!("the session is ending: panes that end now stay saved");
            }
            return 1; // fine by us
        }
        unsafe { DefWindowProcW(w, msg, wp, lp) }
    }
    std::thread::spawn(|| {
        let class: Vec<u16> = "kaptn-daemon\0".encode_utf16().collect();
        let wc = WndClass { style: 0, proc_: on_message, cls_extra: 0, wnd_extra: 0, instance: std::ptr::null_mut(), icon: std::ptr::null_mut(), cursor: std::ptr::null_mut(), background: std::ptr::null_mut(), menu: std::ptr::null(), class: class.as_ptr() };
        let null = std::ptr::null_mut();
        // A top-level window, never shown: message-only windows don't get the session's broadcasts.
        let w = unsafe {
            RegisterClassW(&wc);
            CreateWindowExW(0, class.as_ptr(), class.as_ptr(), 0, 0, 0, 0, 0, null, null, null, null)
        };
        if w.is_null() {
            return eprintln!("no window to hear the session end; the exit grace covers it");
        }
        let mut msg = [0usize; 8]; // a MSG (48 bytes on 64-bit), with room to spare
        while unsafe { GetMessageW(msg.as_mut_ptr().cast(), null, 0, 0) } > 0 {
            unsafe { DispatchMessageW(msg.as_ptr().cast()) };
        }
    });
}

#[cfg(not(windows))]
fn watch_for_the_end() {}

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
    watch_for_the_end();
    let token = secret();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let info = DaemonInfo { port: listener.local_addr()?.port(), token: token.clone(), pid: std::process::id(), version: crate::BUILD.into() };

    let (save, asks) = std::sync::mpsc::sync_channel(1);
    let st = Arc::new(St {
        token,
        panes: Default::default(),
        next_id: AtomicU32::new(1),
        events: broadcast::channel(1024).0,
        next_conn: AtomicU64::new(1),
        // As it was saved: the panes it holds come back below, into their places (fitting it to no
        // panes now would empty every tab, and each pane coming back would get a new one).
        layout: Mutex::new(layout::Current { layout: startup_state(&layout::path()).filter(|l: &layout::Layout| !l.workspaces.is_empty()).unwrap_or_else(|| layout::Layout::fit(None, &[], &[])), rev: 0 }),
        accounts: agents::Accounts::new(&state_dir()),
        trackers: crate::trackers::Trackers::new(&state_dir()),
        settings: Mutex::new(settings::load()),
        save,
        writing: Mutex::new(()),
        held: Default::default(),
        runs: Default::default(),
        news: Default::default(),
        seen: Default::default(),
        captain: Default::default(),
        offset: crate::watches::saved_offset().into(),
    });
    let s = st.clone();
    std::thread::spawn(move || saved::saver(s, asks));
    // Before the daemon is announced (daemon.json): a window connecting finds every pane back.
    saved::restore(&st);
    // Flows are the dev edition's: the public one neither brings runs back nor ticks for them.
    if crate::DEV {
        crate::runner::resume(&st);
        crate::runner::spawn_thread(st.clone());
    }
    {
        // Back in shape over the panes that came back (a pane the layout lacked gets a tab, but a
        // Captain chat's agents: they're its; in the public edition, with no Captain to list them, a
        // tab too).
        let alive: Vec<u32> = st.all_panes().iter().filter(|p| !p.login).map(|p| p.id).collect();
        let apart: Vec<u32> = st.all_panes().iter().filter(|p| crate::DEV && p.parent_thread().is_some()).map(|p| p.id).collect();
        let mut cur = st.layout.lock().unwrap();
        cur.layout = layout::Layout::fit(Some(cur.layout.clone()), &alive, &apart);
    }
    layout::persist(&st);
    write_atomic(&info_path(), &serde_json::to_vec(&info)?)?;
    eprintln!("{} kaptn {} daemon on 127.0.0.1:{}", crate::resume::stamp(), crate::BUILD, info.port);
    // Archiving worktrees and remote access are the dev edition's.
    if crate::DEV {
        let s = st.clone();
        std::thread::spawn(move || crate::archive::watch(s));
        crate::remote::apply(&st);
    }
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

#[cfg(test)]
mod tests {
    #[test]
    fn the_log_is_kept_across_starts_and_trimmed_from_a_line() {
        let dir = std::env::temp_dir().join(format!("kaptn-log-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("daemon.log");
        std::fs::write(&path, "before a restart\n").unwrap();
        drop(super::log_file(&path).unwrap());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "before a restart\n", "kept, not emptied");
        // Past its size: its newer half, starting at a line.
        let line = "x".repeat(99) + "\n";
        std::fs::write(&path, line.repeat((super::LOG_MAX / 100 + 10) as usize)).unwrap();
        drop(super::log_file(&path).unwrap());
        let kept = std::fs::read_to_string(&path).unwrap();
        assert!(kept.len() as u64 <= super::LOG_MAX / 2 && kept.starts_with(&line), "{}", kept.len());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_stamp_says_the_time_in_utc() {
        let s = crate::resume::stamp();
        assert!(s.len() == 20 && s.ends_with('Z') && s.as_bytes()[10] == b' ', "{s}");
    }
}
