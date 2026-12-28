//! Own the process group during package resolution and server execution.
use super::{Event, Fields};
use crate::json;
use std::ffi::OsString;
use std::fs;
use std::io::{self, BufRead, BufReader, Read};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::mpsc::{self, SyncSender};
use std::thread;
use std::time::{Duration, Instant};

extern "C" {
    fn getppid() -> i32;
    fn signal(sig: i32, handler: usize) -> usize;
    fn kill(pid: i32, sig: i32) -> i32;
}

static STOP: AtomicBool = AtomicBool::new(false);

// A first npx download can take this long. A shorter limit repeats it in the direct start.
const LOOKUP_LIMIT: Duration = Duration::from_secs(30);

/// True after TERM, HUP, INT or the loss of the client process.
pub fn stopped() -> bool {
    STOP.load(SeqCst)
}

extern "C" fn stop(_: i32) {
    STOP.store(true, SeqCst);
}

fn signal_group(group: i32, sig: i32) -> bool {
    // SAFETY: each child leads its own group. Never target the client's group.
    group > 0 && unsafe { kill(-group, sig) == 0 }
}

pub fn watch(tx: SyncSender<Event>) {
    // SAFETY: getppid has no arguments and the signal handler only sets an atomic flag.
    let parent = unsafe { getppid() };
    for sig in [1, 2, 15] {
        unsafe { signal(sig, stop as *const () as usize) };
    }
    let input = tx.clone();
    thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            if input.send(Event::Client(line)).is_err() {
                return;
            }
        }
        let _ = input.send(Event::Close);
    });
    // A client can die while another process still holds its pipe open.
    thread::spawn(move || {
        while !STOP.load(SeqCst) && unsafe { getppid() } == parent {
            thread::sleep(Duration::from_millis(100));
        }
        stop(0);
        let _ = tx.send(Event::Close);
    });
}

pub struct Server(pub Child, Option<mpsc::Sender<()>>);

impl Server {
    pub fn terminate(&self) {
        signal_group(self.0.id() as i32, 15);
    }

    pub fn close_input(&mut self) {
        if self.1.is_some() {
            return;
        }
        drop(self.0.stdin.take());
        let group = self.0.id() as i32;
        let (done, rx) = mpsc::channel();
        self.1 = Some(done);
        // The relay continues draining stdout while the server closes its browser.
        thread::spawn(move || {
            for (seconds, sig) in [(3, 15), (1, 9)] {
                if rx.recv_timeout(Duration::from_secs(seconds)) != Err(mpsc::RecvTimeoutError::Timeout) {
                    return;
                }
                if !signal_group(group, sig) {
                    return;
                }
            }
        });
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let group = self.0.id() as i32;
        if self.0.try_wait().is_ok_and(|s| s.is_some()) && !signal_group(group, 0) {
            return;
        }
        self.close_input();
        let _ = self.0.wait();
        // Keep the shutdown timer alive for descendants after the leader exits.
        let deadline = Instant::now() + Duration::from_secs(5);
        while signal_group(group, 0) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(25));
        }
    }
}

fn spawn(command: &mut Command) -> io::Result<Server> {
    if STOP.load(SeqCst) {
        return Err(io::ErrorKind::Interrupted.into());
    }
    Ok(Server(command.process_group(0).stdout(Stdio::piped()).spawn()?, None))
}

// Resolve from outside the project so a local .bin cannot shadow the pin.
// npx exits before the executable starts. Never evaluate a shell command from stdout.
fn installed(args: &[OsString], dir: &Path) -> Option<Command> {
    let [_, bin, npx, yes, pin, rest @ ..] = args else { return None };
    if npx != "npx" || yes != "-y" {
        return None;
    }
    let (package, version) = pin.to_str()?.rsplit_once('@')?;
    if package.is_empty() || version.is_empty() {
        return None;
    }
    let mut lookup = spawn(
        Command::new(npx)
            .current_dir(dir)
            .stdin(Stdio::null())
            .args(["-y", "--package"])
            .arg(pin)
            .args(["--", "/usr/bin/which"])
            .arg(bin),
    )
    .ok()?;
    let mut out = lookup.0.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut path = String::new();
        let _ = tx.send(out.read_to_string(&mut path).map(|_| path));
    });
    let deadline = Instant::now() + LOOKUP_LIMIT;
    while lookup.0.try_wait().ok()?.is_none() {
        if Instant::now() >= deadline || STOP.load(SeqCst) {
            signal_group(lookup.0.id() as i32, 15);
            return None;
        }
        thread::sleep(Duration::from_millis(20));
    }
    if !lookup.0.wait().ok()?.success() {
        return None;
    }
    let path = rx.recv_timeout(deadline.saturating_duration_since(Instant::now())).ok()?.ok()?;
    drop(lookup);
    let file = fs::canonicalize(path.trim()).ok()?;
    let root = file.ancestors().find(|p| p.join("package.json").is_file())?;
    let manifest = fs::read_to_string(root.join("package.json")).ok()?;
    let fields = json::fields(&manifest)?;
    if fields.field("name")? != format!("\"{package}\"") || fields.field("version")? != format!("\"{version}\"") {
        return None;
    }
    let mut command = Command::new(file);
    command.args(rest);
    Some(command)
}

pub fn start(args: &[OsString], dir: Option<&Path>, tx: SyncSender<Event>) -> io::Result<Server> {
    let (installed, original) = if args[0] == "--npm-bin" {
        (dir.and_then(|path| installed(args, path)), args.get(2..).unwrap_or_default())
    } else {
        (None, args)
    };
    let (program, rest) = original.split_first().ok_or(io::ErrorKind::InvalidInput)?;
    let mut command = installed.unwrap_or_else(|| {
        let mut cmd = Command::new(program);
        cmd.args(rest);
        cmd
    });
    let mut server = spawn(command.stdin(Stdio::piped()))?;
    let out = server.0.stdout.take().unwrap();
    thread::spawn(move || {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            if tx.send(Event::Server(line)).is_err() {
                return;
            }
        }
        let _ = tx.send(Event::End);
    });
    Ok(server)
}
