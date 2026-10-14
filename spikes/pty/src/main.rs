//! Spike S4/S5: run a TUI in a PTY, mirror it into an alacritty_terminal grid,
//! drive it with scripted steps, dump the screen.
//!
//! usage: pty [step ...] -- cmd [args...]
//! steps: wait:<secs>   wait until output is quiet for 2s (or <secs> max)
//!        paste:<text>  bracketed paste, then Enter
//!        key:<name>    enter | esc | up | down | ctrl-c
//!        dump          print the visible grid
use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::{test::TermSize, Config, Term};
use alacritty_terminal::vte::ansi::Processor;
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

type Writer = Arc<Mutex<Box<dyn Write + Send>>>;

#[derive(Clone)]
struct Listener(Writer);

impl EventListener for Listener {
    // The grid answers terminal queries (cursor position, device attributes);
    // ConPTY and most TUIs block until those replies arrive.
    fn send_event(&self, event: Event) {
        if let Event::PtyWrite(s) = event {
            let mut w = self.0.lock().unwrap();
            let _ = w.write_all(s.as_bytes());
            let _ = w.flush();
        }
    }
}

const COLS: u16 = 120;
const ROWS: u16 = 40;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let split = args.iter().position(|a| a == "--").expect("missing --");
    let (steps, cmd) = (&args[..split], &args[split + 1..]);

    let pair = native_pty_system()
        .openpty(PtySize { rows: ROWS, cols: COLS, pixel_width: 0, pixel_height: 0 })
        .unwrap();
    let mut cb = CommandBuilder::new(&cmd[0]);
    cb.args(&cmd[1..]);
    cb.cwd(std::env::current_dir().unwrap());
    cb.env("TERM", "xterm-256color");
    let mut child = pair.slave.spawn_command(cb).unwrap();
    drop(pair.slave);

    let writer: Writer = Arc::new(Mutex::new(pair.master.take_writer().unwrap()));
    let term = Arc::new(Mutex::new(Term::new(
        Config::default(),
        &TermSize::new(COLS as usize, ROWS as usize),
        Listener(writer.clone()),
    )));
    let last = Arc::new(Mutex::new(Instant::now()));
    let total = Arc::new(Mutex::new(0usize));

    {
        let (term, last, total) = (term.clone(), last.clone(), total.clone());
        let mut reader = pair.master.try_clone_reader().unwrap();
        std::thread::spawn(move || {
            let mut parser: Processor = Processor::new();
            let mut buf = [0u8; 8192];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                parser.advance(&mut *term.lock().unwrap(), &buf[..n]);
                *last.lock().unwrap() = Instant::now();
                *total.lock().unwrap() += n;
            }
        });
    }

    let send = |bytes: &[u8]| {
        let mut w = writer.lock().unwrap();
        w.write_all(bytes).unwrap();
        w.flush().unwrap();
    };

    let start = Instant::now();
    for step in steps {
        let (op, val) = step.split_once(':').unwrap_or((step, ""));
        eprintln!("[{:>5.1}s] {step}", start.elapsed().as_secs_f32());
        match op {
            "wait" => {
                let max = Duration::from_secs(val.parse().unwrap_or(30));
                let t0 = Instant::now();
                std::thread::sleep(Duration::from_millis(500));
                while t0.elapsed() < max && last.lock().unwrap().elapsed() < Duration::from_secs(2) {
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
            "paste" => {
                send(format!("\x1b[200~{val}\x1b[201~").as_bytes());
                std::thread::sleep(Duration::from_millis(300));
                send(b"\r");
            }
            "type" => send(val.as_bytes()),
            "sleep" => std::thread::sleep(Duration::from_millis(val.parse().unwrap())),
            "key" => send(match val {
                "enter" => b"\r",
                "esc" => b"\x1b",
                "up" => b"\x1b[A",
                "down" => b"\x1b[B",
                "ctrl-c" => b"\x03",
                other => panic!("unknown key {other}"),
            }),
            "dump" => {
                let t = term.lock().unwrap();
                let g = t.grid();
                println!("----- screen @ {:.1}s, {} bytes read -----", start.elapsed().as_secs_f32(), total.lock().unwrap());
                for l in 0..g.screen_lines() {
                    let row = &g[Line(l as i32)];
                    let s: String = (0..g.columns()).map(|c| row[Column(c)].c).collect();
                    println!("{}", s.trim_end());
                }
                println!("-----");
            }
            other => panic!("unknown step {other}"),
        }
    }
    let _ = child.kill();
}
