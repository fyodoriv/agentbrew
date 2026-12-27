//! `agentbrew-hook run-group <id>...`: one dispatcher group, native first.
//!
//! The fronts answer the leading checks of the group in this process. An allow
//! or a bypass prints nothing and exits 0, so such a check needs nothing else.
//! A block goes to the dispatcher, which asks the front again and merges what
//! it prints. From the first check that needs its script, `dispatch.sh`
//! runs the rest, with this binary as its `--front`. So the order, the first
//! block, the merged output and rewritten input stay the dispatcher's own.
//! Contract: docs/hook-protocol.md "Native group runner".

use crate::{fronts, native};
use std::env;
use std::ffi::OsString;
use std::io::{self, Read};
use std::path::Path;
use std::process::ExitCode;

/// The dispatcher that `agentbrew sync` deploys beside the check scripts.
const DISPATCHER: &str = "dispatch.sh";

/// How many leading checks the fronts answered on this event.
fn answered(dir: &Path, ids: &[String], event: &[u8]) -> usize {
    let env: native::EnvFn = &|name| env::var_os(name);
    ids.iter()
        .take_while(|id| {
            let script = crate::script_path(dir, id);
            fronts::find(id)
                .and_then(|front| native::ready(front, &script, env).map(|log| (front, log)))
                .is_some_and(|(front, log)| native::answer(front, event, env, &log, false))
        })
        .count()
}

/// The event as `dispatch.sh` hands it to a check: one trailing newline.
fn one_newline(mut event: Vec<u8>) -> Vec<u8> {
    while event.last() == Some(&b'\n') {
        event.pop();
    }
    event.push(b'\n');
    event
}

pub fn run(ids: &[String]) -> ExitCode {
    let dir = match crate::env_scripts_dir() {
        Ok(dir) => dir,
        Err(code) => return code,
    };
    let mode = crate::native_mode();
    let mut raw = Vec::new();
    // A stdin that fails part way goes on as far as it was read, as in `dispatch.sh`.
    let _ = io::stdin().lock().read_to_end(&mut raw);
    let event = one_newline(raw);
    let done = if mode == "0" { 0 } else { answered(&dir, ids, &event) };
    let rest = &ids[done..];
    if rest.is_empty() {
        return ExitCode::SUCCESS;
    }
    if mode == "only" {
        return ExitCode::from(native::EXIT_UNDECIDED);
    }
    let dispatcher = dir.join(DISPATCHER);
    if !dispatcher.is_file() {
        return crate::fail(
            crate::EXIT_NOT_FOUND,
            &format!("no dispatcher {}; run `agentbrew sync` to deploy it", dispatcher.display()),
        );
    }
    let mut args = vec![dispatcher.into_os_string()];
    if mode != "0" {
        if let Ok(exe) = env::current_exe() {
            args.extend([OsString::from("--front"), exe.into_os_string()]);
        }
    }
    args.extend(rest.iter().map(OsString::from));
    crate::start_bash(&args, Some(event), rest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_event_ends_in_one_newline() {
        for event in [&b"{}"[..], b"{}\n", b"{}\n\n\n"] {
            assert_eq!(one_newline(event.to_vec()), b"{}\n");
        }
    }
}
