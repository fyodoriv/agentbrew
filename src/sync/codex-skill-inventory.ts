import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import yaml from "js-yaml";
import { sync as atomicWrite } from "write-file-atomic";
import { withCodexConfigLock } from "../core/codex-config-lock.js";
import { expandHome } from "../utils.js";
import { discoveryHome, installedPath } from "./codex-discovery.js";
import { type CodexSkill, FINDER, planCodexBudget } from "./codex-skill-budget.js";

// Query an empty workspace so a repository cannot change user-wide preferences.
async function discover(home: string): Promise<CodexSkill[]> {
  const cwd = mkdtempSync(join(tmpdir(), "agentbrew-skills-"));
  try {
    const probe = discoveryHome(home, cwd, configText(home));
    const inventory = await new Promise<CodexSkill[]>((resolve, reject) => {
      const child = spawn("codex", ["app-server"], {
        cwd,
        env: { ...process.env, HOME: dirname(probe), CODEX_HOME: probe },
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
    return inventory.flatMap((skill) => {
      const file = installedPath(skill.path, home, probe);
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
        return [{ ...skill, path: skill.scope === "system" ? file : realpathSync(file) }];
      }
      // A fresh install still needs room for built-ins on its first real startup.
      return skill.scope === "system" ? [{ ...skill, path: "" }] : [];
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export async function codexInventory(home: string) {
  return (await discover(home)).filter(
    (skill) => skill.path && statSync(skill.path, { throwIfNoEntry: false })?.isFile(),
  );
}

const finder = `---
name: ${FINDER}
description: Find and use an installed skill by exact name when it is missing from the startup list.
---
Run agentbrew doctor --find <name> with the exact requested name as a single quoted argument.
Read only the returned SKILL.md for that request. If several paths match, ask which to use.
Do not enable plugins or change settings.
On no match, say that Codex lists no enabled skill by that name: an app may bundle it (such as Orca's orchestration skill), or it may be disabled.
`;

// Sync rewrites this exact earlier text. Any other text belongs to the owner.
const earlierFinder = finder.replace(/On no match,.*\n/, "");

export function configText(home: string) {
  const path = join(home, "config.toml");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

// Codex reports explicit-only commands as enabled even though they consume no prompt rows.
function usesPrompt(skill: CodexSkill) {
  if (!skill.path) return true;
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
    const skills = await discover(home);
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
    return;
  }
  // A symlink belongs to the owner, so sync never writes through it.
  const linked = [folder, path].some((entry) => lstatSync(entry).isSymbolicLink());
  const current = readFileSync(path, "utf8");
  if (current === finder) return;
  if (linked || current !== earlierFinder) throw new Error("Finder already exists");
  try {
    atomicWrite(path, finder); // keeps the file's own mode
  } catch (error) {
    // A read-only folder keeps the earlier text, and sync still writes the settings.
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "EACCES" && code !== "EPERM" && code !== "EROFS") throw error;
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
