//! Own the process group during package resolution and server execution.
use super::{Event, Fields};
use crate::json;
use std::ffi::OsString;
use std::fs;
use std::io::{self, BufRead, BufReader, Read};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering::SeqCst};
use std::sync::mpsc::SyncSender;
use std::thread;
use std::time::Duration;

extern "C" {
    fn getppid() -> i32;
    fn signal(sig: i32, handler: usize) -> usize;
    fn kill(pid: i32, sig: i32) -> i32;
}

static STOP: AtomicBool = AtomicBool::new(false);
static GROUP: AtomicI32 = AtomicI32::new(0);

extern "C" fn stop(_: i32) {
    STOP.store(true, SeqCst);
}

fn terminate() {
    let group = GROUP.load(SeqCst);
    if group > 0 {
        // SAFETY: each child leads its own group. Never target the client's group.
        unsafe { kill(-group, 9) };
    }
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
        stop(0);
        let _ = input.send(Event::End);
    });
    // A client can die while another process still holds its pipe open.
    // Also interrupt a blocked package lookup or pipe write on shutdown.
    thread::spawn(move || {
        while !STOP.load(SeqCst) && unsafe { getppid() } == parent {
            thread::sleep(Duration::from_millis(100));
        }
        stop(0);
        terminate();
        let _ = tx.send(Event::End);
    });
}

pub struct Server(pub Child);

impl Drop for Server {
    fn drop(&mut self) {
        terminate();
        GROUP.store(0, SeqCst);
        let _ = self.0.wait();
    }
}

fn spawn(command: &mut Command) -> io::Result<Server> {
    let child = Server(command.process_group(0).stdout(Stdio::piped()).spawn()?);
    GROUP.store(child.0.id() as i32, SeqCst);
    if STOP.load(SeqCst) {
        return Err(io::ErrorKind::Interrupted.into());
    }
    Ok(child)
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
    let mut path = String::new();
    lookup.0.stdout.take()?.read_to_string(&mut path).ok()?;
    if !lookup.0.wait().ok()?.success() {
        return None;
    }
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

pub fn start(args: &[OsString], dir: &Path, tx: SyncSender<Event>) -> io::Result<Server> {
    let mut command = if args[0] == "--npm-bin" {
        installed(args, dir).ok_or(io::ErrorKind::NotFound)?
    } else {
        let mut cmd = Command::new(&args[0]);
        cmd.args(&args[1..]);
        cmd
    };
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
