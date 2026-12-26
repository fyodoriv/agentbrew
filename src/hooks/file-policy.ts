import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadManifestFile, type ManifestHookEntry } from "./manifest.js";

const root = fileURLToPath(new URL("../../", import.meta.url));

export function fileRules(hooks: ManifestHookEntry[]) {
  return hooks.filter(
    (rule) => rule.matcher?.split("|").includes("Write") && ["PreToolUse", "PostToolUse"].includes(rule.event),
  );
}

type Context = { session_id?: string; transcript_path?: string };
type Event = Context & {
  cwd: string;
  hook_event_name: string;
  tool_name: string;
  tool_input: { file_path: string; content: string };
};

function replay(rule: ManifestHookEntry, event: Event) {
  const result = spawnSync("bash", [join(root, "hooks", rule.script)], {
    cwd: event.cwd,
    input: JSON.stringify(event),
    encoding: "utf8",
    timeout: 15000,
  });
  // Never relay file excerpts or session data from a hook.
  if (result.stderr || result.stdout) console.error("Review file policy:", rule.id);
  if (result.error || result.status !== 0) return 2;
  if (result.stdout.trim()) {
    const verdict = JSON.parse(result.stdout);
    if (verdict.decision === "block" || verdict.hookSpecificOutput?.permissionDecision === "deny") return 2;
  }
  return 0;
}

function stagedPath(cwd: string, name: string) {
  if (/(^|\/)(\.env(\..*)?|credentials\.json|[^/]+\.(pem|key))$/i.test(name)) throw Error("Protected path");
  const file = join(cwd, name);
  if (!lstatSync(file).isFile() || realpathSync(file) !== file) throw Error("Unsupported staged path");
  return file;
}

// Scope is one index check. Disk-reading hooks must see exactly the staged text.
export function checkIndex(cwd: string, rules: ManifestHookEntry[], context: Context, run = replay) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  const tree = git("write-tree").toString().trim();
  const paths = git("diff", "--cached", "--no-renames", "--name-only", "--diff-filter=ACMT", "-z");
  const decode = (data: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  for (const name of decode(paths).split("\0").filter(Boolean)) {
    const file = stagedPath(cwd, name);
    const bytes = git("cat-file", "blob", `${tree}:${name}`);
    if (bytes.includes(0)) throw Error("Binary change needs review");
    if (!bytes.equals(readFileSync(file))) throw Error("Review partially staged file");
    const content = decode(bytes);
    for (const rule of rules) {
      const event = {
        ...context,
        cwd,
        hook_event_name: rule.event,
        tool_name: "Write",
        tool_input: { file_path: file, content },
      };
      if (run(rule, event) !== 0) throw Error(`File policy refused: ${rule.id}`);
    }
  }
  if (tree !== git("write-tree").toString().trim()) throw Error("Index changed during review");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const manifest = loadManifestFile(join(root, "hooks", "manifest.yaml"));
    if (!manifest) throw Error("Missing file policy");
    const { session_id, transcript_path } = JSON.parse(readFileSync(0, "utf8"));
    if (!session_id || !transcript_path) throw Error("Missing session context");
    const cwd = realpathSync(execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trimEnd());
    checkIndex(cwd, fileRules(manifest.hooks), { session_id, transcript_path });
  } catch (error) {
    console.error(
      error instanceof Error && error.message.startsWith("File policy refused:")
        ? error.message
        : "Could not verify staged files",
    );
    process.exitCode = 2;
  }
}
