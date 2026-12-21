import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readTomlStrict } from "../mcp/mcp.js";
import { expandHome } from "../utils.js";

const DEFAULT_PROJECT_DOC_MAX_BYTES = 32 * 1024;
const INSTRUCTION_FILES = ["AGENTS.override.md", "AGENTS.md"];
const PROJECT_SEPARATOR_BYTES = Buffer.byteLength("\n\n--- project-doc ---\n\n");
const BLANK = /^\p{White_Space}*$/u;

interface InstructionFileSize {
  file: string;
  bytes: number;
}

export interface CodexInstructionBytes {
  configFile: string;
  projectDocMaxBytes: number;
  global?: InstructionFileSize;
  project: {
    bytes: number;
    loadedBytes: number;
    overLimit: boolean;
    files: (InstructionFileSize & { loadedBytes: number })[];
  };
  combined: {
    bytes: number;
    lowerBound: true;
    status: "above-limit" | "unknown" | "disabled";
  };
}

function isFile(file: string): boolean {
  return statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

function localProjectDirectories(cwd: string, markers: string[]): string[] {
  if (markers.length === 0) return [cwd];
  const directories = [cwd];
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (markers.some((marker) => existsSync(join(dir, marker)))) return directories.reverse();
    const parent = dirname(dir);
    if (parent === dir) return [cwd];
    directories.push(parent);
  }
}

function filenameList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.every((name): name is string => typeof name === "string")) return undefined;
  return value.filter(
    (name) =>
      name !== "" &&
      name !== "." &&
      name !== ".." &&
      !name.includes("/") &&
      !name.includes("\0") &&
      !(process.platform === "win32" && /[\\:]/.test(name)),
  );
}

function globalFileSize(home: string): InstructionFileSize | undefined {
  for (const name of INSTRUCTION_FILES) {
    const file = join(home, name);
    if (!isFile(file)) continue;
    const text = readFileSync(file, "utf8");
    if (!BLANK.test(text)) return { file, bytes: Buffer.byteLength(text) };
  }
  return undefined;
}

function measureProject(directories: string[], names: string[], limit: number) {
  const files: CodexInstructionBytes["project"]["files"] = [];
  let bytes = 0;
  let remaining = limit;
  let textBytes = 0;

  for (const directory of directories) {
    const file = names.map((name) => join(directory, name)).find(isFile);
    if (!file) continue;
    const data = readFileSync(file);
    if (BLANK.test(data.toString("utf8"))) continue;
    const prefix = data.subarray(0, remaining);
    const text = prefix.toString("utf8");
    const loadedBytes = BLANK.test(text) ? 0 : prefix.length;
    bytes += data.length;
    remaining -= loadedBytes;
    files.push({ file, bytes: data.length, loadedBytes });

    if (loadedBytes === 0) continue;
    if (textBytes > 0) textBytes += 2;
    textBytes += Buffer.byteLength(text);
  }

  return {
    project: { bytes, loadedBytes: limit - remaining, overLimit: limit > 0 && bytes > limit, files },
    textBytes,
  };
}

export function collectCodexInstructionBytes(cwd = process.cwd()): CodexInstructionBytes | undefined {
  const home = resolve(cwd, process.env.CODEX_HOME || expandHome("~/.codex"));
  const configFile = join(home, "config.toml");
  try {
    const config = readTomlStrict(configFile);
    const limit = config.project_doc_max_bytes ?? DEFAULT_PROJECT_DOC_MAX_BYTES;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0) return undefined;
    const names = [...INSTRUCTION_FILES, ...(filenameList(config.project_doc_fallback_filenames) ?? [])];
    const directories = localProjectDirectories(cwd, filenameList(config.project_root_markers) ?? [".git"]);
    const global = globalFileSize(home);
    const { project, textBytes } = measureProject(directories, names, limit);
    const combinedBytes = (global?.bytes ?? 0) + textBytes + (global && textBytes > 0 ? PROJECT_SEPARATOR_BYTES : 0);

    return {
      configFile,
      projectDocMaxBytes: limit,
      ...(global ? { global } : {}),
      project,
      combined: {
        bytes: combinedBytes,
        lowerBound: true,
        status: limit === 0 ? "disabled" : combinedBytes > limit ? "above-limit" : "unknown",
      },
    };
  } catch {
    // Parse and read errors may include instruction or config text.
    return undefined;
  }
}
