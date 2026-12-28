use super::Fields;
use crate::json;
use std::collections::hash_map::DefaultHasher;
use std::env;
use std::ffi::OsString;
use std::fs::{self, DirBuilder, OpenOptions};
use std::hash::{Hash, Hasher};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

pub struct Discovery {
    pub protocol: String,
    pub init: String,
    pub list: String,
}

pub fn location(args: &[OsString]) -> io::Result<PathBuf> {
    let base = env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))
        .ok_or(io::ErrorKind::NotFound)?;
    let dir = base.join("agentbrew/mcp");
    let mut hash = DefaultHasher::new();
    args.hash(&mut hash);
    let dir = dir.join(format!("v2-{:016x}", hash.finish()));
    DirBuilder::new().recursive(true).mode(0o700).create(&dir)?;
    Ok(dir)
}

pub fn file(dir: &Path, protocol: &str) -> PathBuf {
    let mut hash = DefaultHasher::new();
    protocol.hash(&mut hash);
    dir.join(format!("{:016x}", hash.finish()))
}

pub fn complete(list: &str) -> bool {
    json::fields(list)
        .is_some_and(|f| f.field("tools").is_some_and(|v| v.starts_with('[')) && f.field("nextCursor").is_none())
}

impl Discovery {
    pub fn read(dir: &Path, requested: &str) -> Option<Self> {
        let data = fs::read_to_string(file(dir, requested)).ok()?;
        let mut lines = data.lines();
        let protocol = lines.next()?;
        let init = lines.next()?;
        let list = lines.next()?;
        json::fields(init)?.field("protocolVersion")?;
        if protocol != requested || !complete(list) || lines.next().is_some() {
            return None;
        }
        Some(Self { protocol: protocol.into(), init: init.into(), list: list.into() })
    }

    pub fn save(&self, dir: &Path) -> io::Result<()> {
        let path = file(dir, &self.protocol);
        let temp = path.with_extension(std::process::id().to_string());
        let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temp)?;
        let result =
            writeln!(file, "{}\n{}\n{}", self.protocol, self.init, self.list).and_then(|_| fs::rename(&temp, path));
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    }
}
