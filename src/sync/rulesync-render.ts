// Pattern: Gateway (Fowler 2002, Patterns of Enterprise Application Architecture). See VISION.md "Pattern conformance index".
/**
 * Renders agentbrew's shared rules and commands with `rulesync generate`, and
 * checks the result against agentbrew's own text.
 *
 * Rulesync runs in a temporary folder with a temporary `HOME` and a minimal
 * environment, so it cannot touch a real agent file. The callers write the
 * returned text themselves: the managed section and the user-edit guard stay
 * agentbrew's.
 *
 * The content returned is always the native text. Rulesync trims and reformats
 * what it reads, so each body sits between two markers, and the text between
 * them must equal the native text (CRLF and LF count as equal). When it does
 * not, or Rulesync is missing, too old or fails, `failure` says why. So every
 * machine writes the same bytes, with or without Rulesync.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { errorMessage } from "../core/errors.js";
import { logSkipped } from "../core/logger.js";

/**
 * Agents whose managed section starts with the `# agentbrew` heading, and the
 * Rulesync target and global output file that render it. `null`: Rulesync has
 * no such target, so agentbrew writes the text itself.
 * `gemini-cli` uses the `antigravity-cli` target, which owns `~/.gemini/GEMINI.md`.
 */
export const RULE_TARGETS: Readonly<Record<string, { target: string; file: string } | null>> = Object.freeze({
  "claude-code": { target: "claudecode", file: ".claude/CLAUDE.md" },
  codex: { target: "codexcli", file: ".codex/AGENTS.md" },
  "gemini-cli": { target: "antigravity-cli", file: ".gemini/GEMINI.md" },
  amp: { target: "amp", file: ".config/amp/AGENTS.md" },
  cline: { target: "cline", file: ".agents/AGENTS.md" },
  copilot: { target: "copilot", file: ".copilot/copilot-instructions.md" },
  firebender: null,
  goose: { target: "goose", file: ".config/goose/.goosehints" },
  kilo: { target: "kilo", file: ".config/kilo/AGENTS.md" },
  "roo-code": { target: "roo", file: ".roo/rules/AGENTS.md" },
});

/** Agents whose commands Rulesync renders. Every other agent gets the source text from agentbrew. */
export const COMMAND_TARGETS: Readonly<Record<string, { target: string; dir: string }>> = Object.freeze({
  "claude-code": { target: "claudecode", dir: ".claude/commands" },
});

/** The oldest release whose output was compared with the native text (51.0.0 and 53.0.0). */
const MIN_MAJOR = 51;
const TIME_LIMIT_MS = 60_000;

const BEGIN = "<!-- rulesync-body -->\n";
const END = "\n<!-- /rulesync-body -->";

export interface Rendered<T> {
  content: T;
  /** Why Rulesync did not confirm (part of) the content. */
  failure?: string;
}

export interface RenderOptions {
  /** Time limit for each `rulesync` call. */
  timeoutMs?: number;
}

interface Source {
  /** Path under `.rulesync/`. */
  path: string;
  frontmatter: string;
  body: string;
}

type Env = Record<string, string>;
type Version = { version: string } | { failure: string };

/** `rulesync --version`, read once for each PATH. */
const versions = new Map<string, Version>();

function reason(e: unknown): string {
  const code = (e as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return "rulesync is not installed";
  if (code === "ETIMEDOUT") return "rulesync ran past its time limit";
  return errorMessage(e).split("\n")[0];
}

function rulesync(args: string[], cwd: string, env: Env, timeout: number): string {
  return execFileSync("rulesync", args, {
    cwd,
    env,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    killSignal: "SIGKILL",
  });
}

function readVersion(cwd: string, env: Env, timeout: number): Version {
  const known = versions.get(env.PATH);
  if (known) return known;
  let found: Version;
  try {
    const version = /^(\d+)\.\d+\.\d+/.exec(rulesync(["--version"], cwd, env, timeout).trim());
    if (!version) found = { failure: "cannot read the rulesync version" };
    else if (Number(version[1]) < MIN_MAJOR)
      found = { failure: `rulesync ${version[0]} is older than ${MIN_MAJOR}.0.0` };
    else found = { version: version[0] };
  } catch (e) {
    logSkipped("sync/rulesync-render/readVersion", e);
    found = { failure: reason(e) };
  }
  versions.set(env.PATH, found);
  return found;
}

/** An output file (under the scratch HOME) and the text it must hold for an agent. */
interface Expected {
  agent: string;
  file: string;
  native: string;
}

const lf = (text: string): string => text.replaceAll("\r\n", "\n");

/** Compare each output with the native text; return why they differ, if they do. */
function compare(home: string, expected: Expected[], version: string): string | undefined {
  const missing: string[] = [];
  const changed = new Set<string>();
  for (const { agent, file, native } of expected) {
    const body = readBody(join(home, file));
    if (body === undefined) missing.push(file);
    else if (lf(body) !== lf(native)) changed.add(agent);
  }
  if (changed.size > 0) return `rulesync ${version} changed the text for ${[...changed].join(", ")}`;
  return missing.length > 0 ? `rulesync ${version} wrote no ${missing.join(", ")}` : undefined;
}

/** Run one `rulesync generate` and check its output. Returns why it did not confirm the text. */
function generate(
  feature: "rules" | "commands",
  targets: string[],
  sources: Source[],
  expected: Expected[],
  options: RenderOptions,
): string | undefined {
  const timeout = options.timeoutMs ?? TIME_LIMIT_MS;
  let root: string | undefined;
  try {
    root = mkdtempSync(join(tmpdir(), "agentbrew-rulesync-"));
    const home = join(root, "home");
    mkdirSync(home);
    // Only PATH and the scratch HOME: CODEX_HOME, XDG_CONFIG_HOME and the like would redirect output.
    const env = { PATH: process.env.PATH ?? "", HOME: home };
    const version = readVersion(root, env, timeout);
    if ("failure" in version) return version.failure;
    for (const source of sources) {
      const path = join(root, ".rulesync", source.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `---\n${source.frontmatter}\n---\n${BEGIN}${source.body}${END}\n`, "utf-8");
    }
    rulesync(["generate", "--global", "--targets", targets.join(","), "--features", feature], root, env, timeout);
    return compare(home, expected, version.version);
  } catch (e) {
    logSkipped("sync/rulesync-render/generate", e);
    return reason(e);
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
}

function readBody(path: string): string | undefined {
  try {
    const text = readFileSync(path, "utf-8");
    const start = text.indexOf(BEGIN);
    const end = text.lastIndexOf(END);
    return start === -1 || end < start ? undefined : text.slice(start + BEGIN.length, end);
  } catch (e) {
    logSkipped("sync/rulesync-render/readBody", e);
    return undefined;
  }
}

/**
 * Managed-section content for each agent in {@link RULE_TARGETS}, without
 * Rulesync: other agents get no entry. Drift compares against this, so a status
 * run spawns nothing.
 */
export function nativeRules(agents: readonly string[], sharedRules: string): Map<string, string> {
  const wanted = agents.filter((agent) => Object.hasOwn(RULE_TARGETS, agent));
  return new Map(wanted.map((agent) => [agent, `# agentbrew\n\n${sharedRules}`]));
}

/** {@link nativeRules}, checked against Rulesync where it has the target. */
export function renderRules(
  agents: readonly string[],
  sharedRules: string,
  options: RenderOptions = {},
): Rendered<Map<string, string>> {
  const content = nativeRules(agents, sharedRules);
  const expected: Expected[] = [];
  const targets: string[] = [];
  for (const [agent, native] of content) {
    const target = RULE_TARGETS[agent];
    if (!target) continue;
    targets.push(target.target);
    expected.push({ agent, file: target.file, native });
  }
  if (targets.length === 0) return { content };
  const source = {
    path: "rules/agentbrew.md",
    frontmatter: 'root: true\ntargets: ["*"]',
    body: `# agentbrew\n\n${sharedRules}`,
  };
  return { content, failure: generate("rules", targets, [source], expected, options) };
}

/** Command content by agent, then by source filename, for each agent in {@link COMMAND_TARGETS}. */
export function renderCommands(
  agents: readonly string[],
  commands: ReadonlyArray<{ filename: string; content: string }>,
  options: RenderOptions = {},
): Rendered<Map<string, Map<string, string>>> {
  const wanted = [...new Set(agents)].filter((agent) => Object.hasOwn(COMMAND_TARGETS, agent));
  if (wanted.length === 0 || commands.length === 0) return { content: new Map() };
  const content = new Map(wanted.map((agent) => [agent, new Map(commands.map((c) => [c.filename, c.content]))]));
  const failure = generate(
    "commands",
    wanted.map((agent) => COMMAND_TARGETS[agent].target),
    commands.map((c) => ({ path: `commands/${c.filename}`, frontmatter: 'targets: ["*"]', body: c.content })),
    wanted.flatMap((agent) =>
      commands.map((c) => ({ agent, file: `${COMMAND_TARGETS[agent].dir}/${c.filename}`, native: c.content })),
    ),
    options,
  );
  return { content, failure };
}
