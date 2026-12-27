import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { discoveryHome } from "../sync/codex-discovery.js";
import { CHARACTER_LIMIT, type CodexSkill, previousSettings } from "../sync/codex-skill-budget.js";
import { codexHome, codexInventory, configText } from "../sync/codex-skill-inventory.js";
import { expandHome } from "../utils.js";

function sourceLabel(skill: CodexSkill, home: string) {
  if (skill.pluginId) return "plugins";
  if (skill.scope === "system") return "built-in";
  if (skill.path.startsWith(join(home, "skills") + sep)) return "Codex";
  if (skill.path.startsWith(expandHome("~/.agents/skills/synced") + sep)) return "shared/synced";
  return "shared";
}

function installedSources(inventory: CodexSkill[], home: string) {
  const counts = new Map<string, number>();
  for (const skill of inventory) {
    const source = sourceLabel(skill, home);
    counts.set(source, (counts.get(source) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([key, n]) => `${key} ${n}`)
    .join(", ");
}

export function measureCodexSkills(prompt: string, inventory: CodexSkill[], home: string) {
  const section = prompt.split("### Available skills\n")[1]?.split("</skills_instructions>")[0]?.trimEnd() ?? "";
  const rows = section.split("\n").filter((line) => line.startsWith("- "));
  const names = rows.map((row) => row.slice(2).split(/: | \[r\d+\]/)[0]);
  const duplicates = names.length - new Set(names).size;
  const described = rows.filter((row) => /: \S/.test(row.replace(/ \(file: .*\)$/, ""))).length;
  const sources = installedSources(inventory, home);
  const ok =
    rows.length > 0 &&
    described === rows.length &&
    !duplicates &&
    section.length <= CHARACTER_LIMIT &&
    !prompt.includes("Exceeded skills context budget");
  const message = `Codex: ${rows.length} listed, ${described} described, ${duplicates} duplicates, ${section.length} characters. Installed: ${sources}.`;
  return { ok, message: ok ? message : `${message} Run agentbrew sync.` };
}

export async function doctorCodexSkills(find?: string) {
  const home = codexHome();
  const cwd = mkdtempSync(join(tmpdir(), "agentbrew-prompt-"));
  try {
    const inventory = await codexInventory(home);
    if (find !== undefined) {
      const { owned } = previousSettings(configText(home));
      const paths = inventory.filter((s) => s.name === find && (s.enabled || owned.has(s.path))).map((s) => s.path);
      return { ok: paths.length > 0, message: paths.join("\n") || "No matching skill." };
    }
    const raw = execFileSync("codex", ["debug", "prompt-input", "hi"], {
      cwd,
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: cwd, CODEX_HOME: discoveryHome(home, cwd, configText(home)) },
    });
    const messages: { content?: { text?: string }[] }[] = JSON.parse(raw);
    const prompt = messages
      .flatMap((m) => m.content ?? [])
      .map((c) => c.text)
      .find((t) => t?.startsWith("<skills_instructions>"));
    return measureCodexSkills(prompt ?? "", inventory, home);
  } catch {
    return { ok: false, message: "Cannot measure Codex skills. Check codex app-server and codex debug prompt-input." };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
