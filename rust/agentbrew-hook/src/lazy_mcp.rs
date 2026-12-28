//! A stdio relay. Only discovery is cached. Tool calls and replies stay on the wire.
mod cache;
mod process;

use crate::json;
use cache::Discovery;
use process::Server;
use std::ffi::OsString;
use std::io::{self, Write};
use std::path::Path;
use std::process::ExitCode;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::time::{Duration, Instant};

enum Event {
    Client(String),
    Server(String),
    End,
}

trait Fields<'a> {
    fn field(&self, name: &str) -> Option<&'a str>;
}

impl<'a> Fields<'a> for Vec<(String, &'a str)> {
    fn field(&self, name: &str) -> Option<&'a str> {
        self.iter().rev().find(|(key, _)| key == name).map(|(_, value)| *value)
    }
}

fn send(server: &mut Server, line: &str) -> io::Result<()> {
    writeln!(server.0.stdin.as_mut().unwrap(), "{line}")
}

fn reply(id: &str, result: &str) -> io::Result<()> {
    writeln!(io::stdout(), r#"{{"jsonrpc":"2.0","id":{id},"result":{result}}}"#)
}

fn failed(line: &str) {
    if let Some(id) = json::fields(line).and_then(|f| f.field("id")) {
        let _ = writeln!(
            io::stdout(),
            r#"{{"jsonrpc":"2.0","id":{id},"error":{{"code":-32001,"message":"MCP server startup failed. Check the installed command and package version, then reconnect."}}}}"#
        );
    }
}

fn protocol<'a>(fields: &impl Fields<'a>) -> String {
    fields.field("params").and_then(json::fields).and_then(|p| p.field("protocolVersion")).unwrap_or("null").to_owned()
}

fn first_page<'a>(fields: &impl Fields<'a>) -> bool {
    fields.field("params").is_none_or(|params| json::fields(params).is_some_and(|p| p.field("cursor").is_none()))
}

const READY: &str = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
const LIST: &str = r#"{"jsonrpc":"2.0","id":"agentbrew-list","method":"tools/list","params":{}}"#;
const CHANGED: &str = r#"{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}"#;

struct Relay<'a> {
    args: &'a [OsString],
    path: &'a Path,
    tx: SyncSender<Event>,
    rx: Receiver<Event>,
}

impl Relay<'_> {
    fn start(&self) -> io::Result<Server> {
        process::start(self.args, self.path.parent().unwrap(), self.tx.clone())
    }

    // Only consume replies to our own handshake. The client can pipeline calls
    // while the server is booting. Server notifications still go to the client.
    fn exchange(&self, server: &mut Server, request: &str, pending: &mut Vec<String>) -> io::Result<String> {
        let id = json::fields(request).and_then(|f| f.field("id")).ok_or(io::ErrorKind::InvalidData)?;
        send(server, request)?;
        let deadline = Instant::now() + Duration::from_secs(30);
        while let Ok(event) = self.rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            match event {
                Event::Client(line) => pending.push(line),
                Event::Server(line) => {
                    let fields = json::fields(&line).unwrap_or_default();
                    if fields.field("method").is_none() && fields.field("id") == Some(id) {
                        return fields.field("result").map(String::from).ok_or(io::ErrorKind::InvalidData.into());
                    }
                    writeln!(io::stdout(), "{line}")?;
                }
                Event::End => break,
            }
        }
        Err(io::ErrorKind::BrokenPipe.into())
    }

    fn replay(&self, saved: &mut Discovery, init: &str, ready: &str, pending: &mut Vec<String>) -> io::Result<Server> {
        let mut server = self.start()?;
        saved.init = self.exchange(&mut server, init, pending)?;
        send(&mut server, ready)?;
        let list = self.exchange(&mut server, LIST, pending)?;
        if json::parse(list.as_bytes()) != json::parse(saved.list.as_bytes()) {
            writeln!(io::stdout(), "{CHANGED}")?;
        }
        saved.list = list;
        if cache::complete(&saved.list) {
            let _ = saved.save(self.path);
        } else {
            let _ = std::fs::remove_file(self.path);
        }
        Ok(server)
    }

    fn warm(&self, mut saved: Discovery) -> io::Result<()> {
        let mut init = String::new();
        let mut ready = READY.to_owned();
        while let Ok(Event::Client(line)) = self.rx.recv() {
            let fields = json::fields(&line).unwrap_or_default();
            match (fields.field("method"), fields.field("id")) {
                (Some(r#""initialize""#), Some(id)) if protocol(&fields) == saved.protocol => {
                    reply(id, &saved.init)?;
                    init = line;
                }
                (Some(r#""ping""#), Some(id)) => reply(id, "{}")?,
                _ if init.is_empty() => return self.cold(Some(line)),
                (Some(r#""notifications/initialized""#), None) => ready = line,
                (Some(r#""tools/list""#), Some(id)) if first_page(&fields) => reply(id, &saved.list)?,
                _ => {
                    let mut pending = vec![line];
                    let Ok(mut server) = self.replay(&mut saved, &init, &ready, &mut pending) else {
                        for request in pending {
                            failed(&request);
                        }
                        return Ok(());
                    };
                    for request in pending {
                        send(&mut server, &request)?;
                    }
                    return self.forward(server, None, None);
                }
            }
        }
        Ok(())
    }

    fn cold(&self, first: Option<String>) -> io::Result<()> {
        match self.start() {
            Ok(server) => self.forward(server, Some(Capture::default()), first),
            Err(_) => {
                if let Some(request) = first {
                    failed(&request);
                } else if let Ok(Event::Client(request)) = self.rx.recv() {
                    failed(&request);
                }
                Ok(())
            }
        }
    }

    fn forward(&self, mut server: Server, mut capture: Option<Capture>, first: Option<String>) -> io::Result<()> {
        for event in first.map(Event::Client).into_iter().chain(&self.rx) {
            match event {
                Event::Client(line) => {
                    if let Some(c) = &mut capture {
                        c.request(&line);
                    }
                    if send(&mut server, &line).is_err() {
                        failed(&line);
                        break;
                    }
                }
                Event::Server(line) => {
                    if let Some(c) = &mut capture {
                        if let Some(saved) = c.response(&line) {
                            let _ = saved.save(self.path);
                            capture = None;
                        }
                    }
                    writeln!(io::stdout(), "{line}")?;
                }
                Event::End => {
                    if let Some(id) = capture.and_then(|c| c.init_id.or(c.list_id)) {
                        failed(&format!(r#"{{"id":{id}}}"#));
                    }
                    break;
                }
            }
        }
        Ok(())
    }
}

#[derive(Default)]
struct Capture {
    init_id: Option<String>,
    list_id: Option<String>,
    protocol: String,
    init: Option<String>,
}

impl Capture {
    fn request(&mut self, line: &str) {
        let Some(fields) = json::fields(line) else { return };
        let id = fields.field("id").map(String::from);
        match fields.field("method") {
            Some(r#""initialize""#) => {
                self.init_id = id;
                self.protocol = protocol(&fields);
            }
            Some(r#""tools/list""#) if first_page(&fields) => self.list_id = id,
            _ => {}
        }
    }

    fn response(&mut self, line: &str) -> Option<Discovery> {
        let fields = json::fields(line)?;
        let id = fields.field("id")?;
        if fields.field("method").is_some() {
            return None;
        }
        if self.init_id.as_deref() == Some(id) {
            self.init_id = None;
            self.init = fields.field("result").map(String::from);
        } else if self.list_id.as_deref() == Some(id) {
            self.list_id = None;
            let list = fields.field("result")?;
            if cache::complete(list) {
                return Some(Discovery { protocol: self.protocol.clone(), init: self.init.take()?, list: list.into() });
            }
        }
        None
    }
}

pub fn run(args: &[OsString]) -> ExitCode {
    if args.is_empty() {
        return ExitCode::from(crate::EXIT_USAGE);
    }
    let Ok(path) = cache::location(args) else {
        eprintln!("Cannot open the MCP cache. Check the cache directory permissions.");
        return ExitCode::FAILURE;
    };
    let (tx, rx) = mpsc::sync_channel(128);
    process::watch(tx.clone());
    let relay = Relay { args, path: &path, tx, rx };
    let result = match Discovery::read(&path) {
        Some(saved) => relay.warm(saved),
        None => relay.cold(None),
    };
    if result.is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
