import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import yaml from "js-yaml";
import { sync as atomicWrite } from "write-file-atomic";
import { withCodexConfigLock } from "../core/codex-config-lock.js";
import { expandHome } from "../utils.js";
import { type CodexSkill, FINDER, planCodexBudget } from "./codex-skill-budget.js";

// Starting Codex refreshes skills/.system even for read-only queries. Give it a
// disposable directory for the duration of the query. Native discovery resolves
// links to their original paths, which keeps file-level exclusions effective.
export function discoveryHome(home: string, scratch: string) {
  const probe = join(scratch, "probe");
  const skills = join(home, "skills");
  mkdirSync(join(probe, "skills"), { recursive: true, mode: 0o700 });
  writeFileSync(join(probe, "config.toml"), configText(home), { mode: 0o600 });
  for (const name of existsSync(skills) ? readdirSync(skills) : []) {
    if (name !== ".system") symlinkSync(join(skills, name), join(probe, "skills", name));
  }
  const cache = join(home, "plugins", "cache");
  if (existsSync(cache)) {
    mkdirSync(join(probe, "plugins"));
    symlinkSync(cache, join(probe, "plugins", "cache"), "dir");
  }
  return probe;
}

// Query an empty workspace so a repository cannot change user-wide preferences.
export async function codexInventory(home: string): Promise<CodexSkill[]> {
  const cwd = mkdtempSync(join(tmpdir(), "agentbrew-skills-"));
  try {
    const probe = discoveryHome(home, cwd);
    const inventory = await new Promise<CodexSkill[]>((resolve, reject) => {
      const child = spawn("codex", ["app-server"], {
        cwd,
        env: { ...process.env, CODEX_HOME: probe },
        stdio: ["pipe", "pipe", "ignore"],
        timeout: 10000,
      });
      const lines = createInterface({ input: child.stdout });
      const fail = () => {
        child.kill();
        reject(new Error("Codex skill inventory unavailable"));
      };
      child.on("error", fail);
      child.stdin.on("error", fail);
      child.on("close", () => reject(new Error("Codex exited before listing skills")));
      const send = (id: number, method: string, params: object) =>
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      lines.on("line", (line) => {
        try {
          const reply = JSON.parse(line);
          if (reply.error) return fail();
          if (reply.id === 0) send(1, "skills/list", { cwds: [cwd] });
          if (reply.id !== 1) return;
          const data = reply.result.data[0];
          if (!Array.isArray(data.skills)) return fail();
          resolve(data.skills);
          child.kill();
        } catch {
          fail();
        }
      });
      send(0, "initialize", { clientInfo: { name: "agentbrew", version: "1" } });
    });
    return inventory.map((skill) =>
      skill.scope === "system" && skill.path.startsWith(probe + sep)
        ? { ...skill, path: join(home, skill.path.slice(probe.length)) }
        : skill,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const finder = `---
name: ${FINDER}
description: Find and use an installed skill by exact name when it is missing from the startup list.
---
Run agentbrew doctor --find <name> with the exact requested name as a single quoted argument.
Read only the returned SKILL.md for that request. If several paths match, ask which to use.
Do not enable plugins or change settings.
`;

export function configText(home: string) {
  const path = join(home, "config.toml");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

// Codex reports explicit-only commands as enabled even though they consume no prompt rows.
function usesPrompt(skill: CodexSkill) {
  const file = join(dirname(skill.path), "agents", "openai.yaml");
  if (!existsSync(file)) return true;
  try {
    const meta = yaml.load(readFileSync(file, "utf8")) as { policy?: { allow_implicit_invocation?: boolean } };
    return meta?.policy?.allow_implicit_invocation !== false;
  } catch {
    return true;
  }
}

export async function syncCodexBudget(
  home: string,
  pins: readonly string[],
  dryRun: boolean,
  warn: (message: string) => void,
) {
  try {
    const skills = await codexInventory(home);
    applyCodexBudget(home, skills.filter(usesPrompt), pins, dryRun, warn);
  } catch {
    warn("Could not apply the Codex skill budget. Check Codex availability, config.toml and finder ownership.");
  }
}

function ensureFinder(home: string) {
  const folder = join(home, "skills", FINDER);
  const path = join(folder, "SKILL.md");
  if (!lstatSync(folder, { throwIfNoEntry: false })) {
    mkdirSync(join(home, "skills"), { recursive: true });
    mkdirSync(folder);
    writeFileSync(path, finder, { flag: "wx" });
  } else if (readFileSync(path, "utf8") !== finder) {
    throw new Error("Finder already exists");
  }
}

export function applyCodexBudget(
  home: string,
  skills: CodexSkill[],
  pins: readonly string[],
  dryRun: boolean,
  warn: (message: string) => void,
) {
  const action = dryRun ? "would disable" : "disabling";
  const update = () => {
    const before = configText(home);
    const plan = planCodexBudget(before, skills, pins);
    if (plan.conflict) warn("Codex owner settings may prevent full descriptions. Check agentbrew doctor.");
    if (plan.plugins && plan.text !== before)
      warn(`Codex: ${action} ${plan.plugins} plugin skills in settings only. Plugin files stay in place.`);
    if (dryRun) return;
    if (plan.hidden.length) ensureFinder(home);
    if (before !== configText(home)) throw new Error("Codex settings changed during update");
    if (before !== plan.text) atomicWrite(join(home, "config.toml"), plan.text, { mode: 0o600 });
  };
  if (dryRun) update();
  else withCodexConfigLock(join(home, "config.toml"), update);
}

export function codexHome() {
  return resolve(expandHome(process.env.CODEX_HOME || "~/.codex"));
}
