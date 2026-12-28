import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { SHARED_RULES_PATH } from "./paths.js";
import { expandHome } from "./utils.js";

const LIST = ".agentbrew-lint.json";
type Pin = { file: string; sentence: string };
type List = { pins?: Pin[]; retiredCommands?: string[] };

function validList(value: unknown): value is List {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).some((key) => key !== "pins" && key !== "retiredCommands")) return false;
  const { pins = [], retiredCommands = [] } = value as List;
  return (
    Array.isArray(pins) &&
    pins.every(
      (p) => typeof p?.file === "string" && p.file.trim() && typeof p.sentence === "string" && p.sentence.trim(),
    ) &&
    Array.isArray(retiredCommands) &&
    retiredCommands.every((c) => typeof c === "string" && /^[\w-]+(?: [\w-]+)*$/.test(c))
  );
}

function readTarget(cwd: string, file: string): string | undefined {
  try {
    const owner = file === "shared-rules";
    if (isAbsolute(file)) return;
    const path = realpathSync(owner ? expandHome(SHARED_RULES_PATH) : join(cwd, file));
    const rel = relative(realpathSync(cwd), path);
    if (!owner && (isAbsolute(rel) || rel.split(sep)[0] === "..")) return;
    if (statSync(path).isFile()) return readFileSync(path, "utf8");
  } catch {
    // Report the configured name only, even for a missing local rule.
    return;
  }
}

function callers(cwd: string, command: string): string[] {
  const pattern = `(^|[^\\w-])${command.replaceAll(" ", "[ \\t]+")}($|[^\\w-])`;
  const args = [
    "--no-config",
    "--hidden",
    "-g",
    "!.git",
    "-g",
    `!${LIST}`,
    "-nH",
    "--only-matching",
    "-e",
    pattern,
    ".",
  ];
  const search = spawnSync("rg", args, { cwd, encoding: "utf8" });
  if (search.status === 1) return [];
  const repeat = `rg --no-config ${args
    .slice(1)
    .map((arg) => `'${arg}'`)
    .join(" ")}`;
  if (search.error || search.status !== 0)
    return [`${LIST} cannot search for retired commands. Check ripgrep and run ${repeat}`];
  const locations = new Set(
    search.stdout
      .trimEnd()
      .split("\n")
      .map((line) => line.replace(/:(\d+):.+$/, ":$1")),
  );
  return [...locations].map((location) => `${location} calls retired command ${command}\n  ${repeat}`);
}

export function lintPins(cwd: string): string[] {
  const path = join(cwd, LIST);
  if (!existsSync(path)) return [];
  let list: unknown;
  try {
    list = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [`${LIST} must be readable JSON`];
  }
  if (!validList(list)) return [`${LIST} expects pins with a file and sentence or retiredCommands with command names`];
  const errors: string[] = [];
  for (const { file, sentence } of list.pins ?? []) {
    const content = readTarget(cwd, file);
    if (content === undefined) errors.push(`${file} cannot read pinned file`);
    else if (!content.includes(sentence)) errors.push(`${file} missing pinned sentence: ${sentence}`);
  }
  for (const command of new Set(list.retiredCommands)) errors.push(...callers(cwd, command));
  return errors;
}
