// Pattern: Gateway (Fowler 2002, Patterns of Enterprise Application Architecture). See VISION.md "Pattern conformance index".
/**
 * Renders agentbrew's shared rules and commands with `rulesync generate`.
 *
 * Rulesync runs in a temporary folder with a temporary `HOME` and a minimal
 * environment, so it cannot touch a real agent file. The callers write the
 * returned text themselves: the managed section and the user-edit guard stay
 * agentbrew's.
 *
 * The text must reach the agent byte for byte, and Rulesync trims and reformats
 * what it reads. So each source body sits between two markers, and only the text
 * between them is taken from the output.
 *
 * When Rulesync is missing or fails, the native text (the same bytes) is
 * returned with `failure` set to the reason.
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

const BEGIN = "<!-- rulesync-body -->\n";
const END = "\n<!-- /rulesync-body -->";

export interface Rendered<T> {
  content: T;
  /** Why Rulesync did not render (part of) the content; the native text is in `content` then. */
  failure?: string;
}

interface Source {
  /** Path under `.rulesync/`. */
  path: string;
  frontmatter: string;
  body: string;
}

/** Run one `rulesync generate` and return the marked body of each wanted output file. */
function generate(
  feature: "rules" | "commands",
  targets: string[],
  sources: Source[],
  outputs: string[],
): Rendered<Map<string, string>> {
  const content = new Map<string, string>();
  let root: string | undefined;
  try {
    root = mkdtempSync(join(tmpdir(), "agentbrew-rulesync-"));
    const home = join(root, "home");
    mkdirSync(home);
    for (const source of sources) {
      const path = join(root, ".rulesync", source.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `---\n${source.frontmatter}\n---\n${BEGIN}${source.body}${END}\n`, "utf-8");
    }
    execFileSync("rulesync", ["generate", "--global", "--targets", targets.join(","), "--features", feature], {
      cwd: root,
      // Only PATH and the scratch HOME: CODEX_HOME, XDG_CONFIG_HOME and the like would redirect output.
      env: { PATH: process.env.PATH ?? "", HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
    const missing: string[] = [];
    for (const output of outputs) {
      const body = readBody(join(home, output));
      if (body === undefined) missing.push(output);
      else content.set(output, body);
    }
    return missing.length > 0 ? { content, failure: `rulesync wrote no ${missing.join(", ")}` } : { content };
  } catch (e) {
    logSkipped("sync/rulesync-render/generate", e);
    const missingBinary = (e as NodeJS.ErrnoException).code === "ENOENT";
    return { content, failure: missingBinary ? "rulesync is not installed" : errorMessage(e).split("\n")[0] };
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

/** Rulesync writes LF line endings; a CRLF source keeps its own. */
function withSourceEndings(rendered: string | undefined, source: string): string {
  return rendered === undefined || rendered === source.replaceAll("\r\n", "\n") ? source : rendered;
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

/** The same entries as {@link nativeRules}, rendered by Rulesync where it has the target. */
export function renderRules(agents: readonly string[], sharedRules: string): Rendered<Map<string, string>> {
  const fallback = nativeRules(agents, sharedRules);
  const targets = [...fallback.keys()].flatMap((agent) => RULE_TARGETS[agent] ?? []);
  if (targets.length === 0) return { content: fallback };
  const run = generate(
    "rules",
    targets.map((t) => t.target),
    [{ path: "rules/agentbrew.md", frontmatter: 'root: true\ntargets: ["*"]', body: `# agentbrew\n\n${sharedRules}` }],
    targets.map((t) => t.file),
  );
  const content = new Map(
    [...fallback].map(([agent, native]) => [
      agent,
      withSourceEndings(run.content.get(RULE_TARGETS[agent]?.file ?? ""), native),
    ]),
  );
  return { content, failure: run.failure };
}

/** Command content by agent, then by source filename, for each agent in {@link COMMAND_TARGETS}. */
export function renderCommands(
  agents: readonly string[],
  commands: ReadonlyArray<{ filename: string; content: string }>,
): Rendered<Map<string, Map<string, string>>> {
  const wanted = [...new Set(agents)].filter((agent) => Object.hasOwn(COMMAND_TARGETS, agent));
  if (wanted.length === 0 || commands.length === 0) return { content: new Map() };
  const run = generate(
    "commands",
    wanted.map((agent) => COMMAND_TARGETS[agent].target),
    commands.map((c) => ({ path: `commands/${c.filename}`, frontmatter: 'targets: ["*"]', body: c.content })),
    wanted.flatMap((agent) => commands.map((c) => `${COMMAND_TARGETS[agent].dir}/${c.filename}`)),
  );
  const content = new Map(
    wanted.map((agent) => [
      agent,
      new Map(
        commands.map((c) => [
          c.filename,
          withSourceEndings(run.content.get(`${COMMAND_TARGETS[agent].dir}/${c.filename}`), c.content),
        ]),
      ),
    ]),
  );
  return { content, failure: run.failure };
}
