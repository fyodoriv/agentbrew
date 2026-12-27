import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { parse, stringify } from "@iarna/toml";
import { expandHome } from "../utils.js";

// The directory map belongs to one discovery run. Resolve aliases once and
// copy only discovery inputs, never a writable link to an installed directory.
function snapshot(source: string, target: string, copies: Map<string, string>) {
  if (!existsSync(source)) return;
  const original = realpathSync(source);
  if (copies.has(original)) return;
  copies.set(original, target);
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if ([".system", ".git", "node_modules"].includes(entry.name)) continue;
    const file = join(source, entry.name);
    const dest = join(target, entry.name);
    const stat = entry.isSymbolicLink() ? statSync(file, { throwIfNoEntry: false }) : entry;
    if (stat?.isDirectory()) {
      snapshot(file, dest, copies);
    } else if (stat?.isFile() && ["skill.md", "openai.yaml", "plugin.json"].includes(entry.name.toLowerCase())) {
      mkdirSync(target, { recursive: true });
      copyFileSync(file, dest);
    }
  }
}

export function discoveryHome(home: string, scratch: string, text: string) {
  const root = realpathSync(scratch);
  const probe = join(root, "probe");
  const skills = join(home, "skills");
  const shared = expandHome("~/.agents/skills");
  const copies = new Map<string, string>();
  mkdirSync(join(probe, "skills"), { recursive: true, mode: 0o700 });
  snapshot(skills, join(probe, "skills"), copies);
  snapshot(join(home, "plugins", "cache"), join(probe, "plugins", "cache"), copies);
  snapshot(shared, join(root, ".agents", "skills"), copies);

  // File-level switches must refer to the copies while Codex reads them.
  const config = parse(text);
  const entries = (config.skills as { config?: { path?: string }[] } | undefined)?.config;
  for (const entry of entries ?? []) {
    if (!entry.path) continue;
    const dir = dirname(entry.path);
    const copy = existsSync(dir) ? copies.get(realpathSync(dir)) : undefined;
    if (copy) entry.path = join(copy, basename(entry.path));
    else if (entry.path.startsWith(join(skills, ".system") + sep))
      entry.path = join(probe, entry.path.slice(home.length));
  }
  writeFileSync(join(probe, "config.toml"), stringify(config), { mode: 0o600 });
  return probe;
}

export function installedPath(path: string, home: string, probe: string) {
  const shared = join(dirname(probe), ".agents", "skills");
  if (path.startsWith(shared + sep)) return join(expandHome("~/.agents/skills"), path.slice(shared.length));
  if (path.startsWith(probe + sep)) return join(home, path.slice(probe.length));
  return path;
}
