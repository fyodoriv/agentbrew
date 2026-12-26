import { closeSync, fstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

function ifPresent(read) {
  try {
    return read();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

/** Yield open descriptors. Each descriptor is valid until the next iteration. */
export function* hookLogFiles(path) {
  const dir = dirname(path);
  const stem = basename(path, ".jsonl");
  const seen = new Set();
  const open = (name) => ifPresent(() => openSync(name, "r"));
  let live = open(path);
  try {
    // Pin the live inode before listing names. If a writer just renamed it,
    // the listing has its archive and the retry can pick up its replacement.
    const names = ifPresent(() => readdirSync(dir)) ?? [];
    live ??= open(path);
    if (live !== undefined) {
      const info = fstatSync(live, { bigint: true });
      seen.add(`${info.dev}:${info.ino}`);
      yield live;
    }
    for (const name of names) {
      if (!name.startsWith(stem) || !/^\.\d{4}-\d{2}-\d{2}(\.\d+)?\.jsonl$/.test(name.slice(stem.length))) continue;
      const archive = open(join(dir, name));
      if (archive === undefined) continue;
      try {
        const info = fstatSync(archive, { bigint: true });
        const identity = `${info.dev}:${info.ino}`;
        if (!info.isFile() || seen.has(identity)) continue;
        seen.add(identity);
        yield archive;
      } finally {
        closeSync(archive);
      }
    }
  } finally {
    if (live !== undefined) closeSync(live);
  }
}

function* readChunks(fd) {
  while (true) {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const count = readSync(fd, buffer);
    if (count === 0) return;
    yield buffer.subarray(0, count);
  }
}

export function* hookLogLines(fd) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  for (const chunk of readChunks(fd)) {
    const lines = (pending + decoder.write(chunk)).split("\n");
    pending = lines.pop();
    yield* lines;
  }
  pending += decoder.end();
  if (pending) yield pending;
}

function* streamLogs(path) {
  let found = false;
  for (const fd of hookLogFiles(path)) {
    // Distinguish a present but empty log from a missing log.
    if (!found) yield "\n";
    found = true;
    // Keep the original bytes for false-block row hashes.
    yield* readChunks(fd);
    yield "\n";
  }
  if (!found) process.exitCode = 1;
}

if (
  basename(process.argv[1] ?? "") === "hook-decision-log.mjs" &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  pipeline(Readable.from(streamLogs(process.argv[2])), process.stdout).catch(() => {
    console.error("Cannot read the hook decision log.");
    process.exitCode = 1;
  });
}
