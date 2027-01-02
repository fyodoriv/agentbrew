// This binary belongs to the M13 scratch harness. AgentBrew does not dispatch to it.
use std::collections::BTreeMap;
use std::error::Error;
use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::process::ExitCode;

use jsonc_parser::{CollectOptions, ParseOptions, parse_to_ast};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use tempfile::NamedTempFile;
use toml_edit::{DocumentMut, InlineTable, Item, Table, Value as TomlValue, value};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Server {
    name: String,
    url: String,
    #[serde(default)]
    headers: BTreeMap<String, String>,
}

fn run() -> Result<()> {
    let marker = Path::new(".mcp-writer-fixture");
    if !fs::symlink_metadata(marker)?.is_file()
        || fs::read_to_string(marker)? != "M13 scratch fixture\n"
    {
        return Err("expected an M13 scratch fixture home".into());
    }
    let client = std::env::args().nth(1).ok_or("missing fixture client")?;
    let (relative, key) = match client.as_str() {
        "claude" => (".claude.json", "mcpServers"),
        "codex" => (".codex/config.toml", "mcp_servers"),
        "opencode-json" => (".config/opencode/opencode.json", "mcp"),
        "opencode-jsonc" => (".config/opencode/opencode.jsonc", "mcp"),
        _ => return Err("unsupported fixture client".into()),
    };

    let server: Server = serde_json::from_reader(io::stdin().lock())?;
    if server.name.is_empty()
        || !server
            .name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        || !server.url.strip_prefix("https://").is_some_and(|rest| {
            rest.starts_with(|character: char| character.is_ascii_alphanumeric())
                && !rest.contains(char::is_whitespace)
        })
        || server.headers.values().any(|header| header.contains("${"))
    {
        return Err("expected an HTTPS fixture server with literal headers".into());
    }

    let path = Path::new(relative);
    let directory = path.parent().expect("fixture config has a parent");
    for parent in directory
        .ancestors()
        .filter(|path| !path.as_os_str().is_empty())
    {
        if !fs::symlink_metadata(parent)?.is_dir() {
            return Err("config parent is not a real directory".into());
        }
    }
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_file() {
        return Err("config is not a regular file".into());
    }
    let text = fs::read_to_string(path)?;
    let next = if client == "codex" {
        edit_toml(&text, key, &server)?
    } else {
        let transport = if client == "claude" { "http" } else { "remote" };
        edit_json(&text, key, &server, transport, client == "opencode-jsonc")?
    };

    let directory = if directory.as_os_str().is_empty() {
        Path::new(".")
    } else {
        directory
    };
    let mut temp = NamedTempFile::new_in(directory)?;
    temp.write_all(next.as_bytes())?;
    temp.as_file().set_permissions(metadata.permissions())?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    Ok(())
}

fn edit_toml(text: &str, key: &str, server: &Server) -> Result<String> {
    let mut doc = text.parse::<DocumentMut>().map_err(|_| "invalid config")?;
    let mut container = Table::new();
    container.set_implicit(true);
    let servers = doc
        .entry(key)
        .or_insert(Item::Table(container))
        .as_table_like_mut()
        .ok_or("invalid config: expected an MCP table")?;
    if servers.contains_key(&server.name) {
        return Err("server already exists".into());
    }

    let mut entry = Table::new();
    entry.insert("url", value(&server.url));
    if !server.headers.is_empty() {
        let headers: InlineTable = server
            .headers
            .iter()
            .map(|(name, header)| (name.as_str(), TomlValue::from(header.as_str())))
            .collect();
        entry.insert("http_headers", value(headers));
    }
    servers.insert(&server.name, Item::Table(entry));
    Ok(doc.to_string())
}

fn edit_json(
    text: &str,
    key: &str,
    server: &Server,
    transport: &str,
    comments: bool,
) -> Result<String> {
    let options = ParseOptions {
        allow_comments: comments,
        allow_loose_object_property_names: false,
        allow_trailing_commas: false,
        allow_missing_commas: false,
        allow_single_quoted_strings: false,
        allow_hexadecimal_numbers: false,
        allow_unary_plus_numbers: false,
    };
    let parsed =
        parse_to_ast(text, &CollectOptions::default(), &options).map_err(|_| "invalid config")?;
    let root = parsed
        .value
        .as_ref()
        .and_then(|node| node.as_object())
        .ok_or("invalid config: expected a JSON object")?;
    let mut entry = json!({ "type": transport, "url": server.url });
    if !server.headers.is_empty() {
        entry["headers"] = serde_json::to_value(&server.headers)?;
    }

    let mut fields = root
        .properties
        .iter()
        .filter(|property| property.name.as_str() == key);
    let field = fields.next();
    if fields.next().is_some() {
        return Err("invalid config: duplicate MCP key".into());
    }
    let (object, name, entry) = match field {
        Some(field) => {
            let servers = field
                .value
                .as_object()
                .ok_or("invalid config: expected an MCP object")?;
            if servers.get(&server.name).is_some() {
                return Err("server already exists".into());
            }
            (servers, server.name.as_str(), entry)
        }
        None => (
            root,
            key,
            Value::Object(Map::from_iter([(server.name.clone(), entry)])),
        ),
    };

    let member = format!(
        "{}: {}",
        serde_json::to_string(name)?,
        serde_json::to_string(&entry)?
    );
    let close = object.range.end - 1;
    let mut next = text.to_string();
    // Insert after any trailing comment. Put the comma before that comment
    // so the comment stays on the same line as the hand-written entry.
    let line_start = text[..close].rfind('\n').map_or(0, |newline| newline + 1);
    let indent = &text[line_start..close];
    if indent.bytes().all(|byte| matches!(byte, b' ' | b'\t')) && line_start > object.range.start {
        let eol = if text[..line_start].ends_with("\r\n") {
            "\r\n"
        } else {
            "\n"
        };
        next.insert_str(line_start, &format!("{indent}  {member}{eol}"));
    } else {
        next.insert_str(close, &format!(" {member} "));
    }
    if let Some(last) = object.properties.last() {
        next.insert(last.range.end, ',');
    }
    Ok(next)
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("mcp-writer-fixture: {error}");
            ExitCode::FAILURE
        }
    }
}
