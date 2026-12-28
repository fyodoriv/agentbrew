import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

const profile = resolve("skill-plugins/workflow/run-goal/scripts/worker-profile");
const key = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
let root: string;
let folder: string;
let file: string;
let env: NodeJS.ProcessEnv;
function run(action: string, ...args: string[]) {
  return spawnSync(profile, [action, folder, ...args], { env, encoding: "utf8" });
}
function git(...args: string[]) {
  execFileSync("git", args, { cwd: folder, env });
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "profile-"));
  folder = join(root, "sample folder");
  file = join(folder, ".claude/settings.local.json");
  env = { HOME: root, PATH: `${root}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  mkdirSync(folder);
  git("init", "-q");
  writeFileSync(join(folder, ".gitignore"), readFileSync(resolve(".gitignore")));
  writeFileSync(join(root, "codex"), '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@"\nexit 7\n', { mode: 0o755 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("restores only managed values after repeated starts and intervening edits", () => {
  mkdirSync(join(folder, ".claude"));
  const old = { env: { [key]: "350000", keep: "yes" }, disableClaudeAiConnectors: false, other: 42 };
  writeFileSync(file, JSON.stringify(old));
  expect(run("status").stdout.trim()).toBe("off");
  expect(run("on").status).toBe(0);
  expect(run("on").status).toBe(0);
  expect(run("status").stdout.trim()).toBe("on");
  const current = JSON.parse(readFileSync(file, "utf8"));
  expect(current).toEqual({ ...old, env: { ...old.env, [key]: "200000" }, disableClaudeAiConnectors: true });
  writeFileSync(file, JSON.stringify({ ...current, later: 1 }));
  expect(run("off").status).toBe(0);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...old, later: 1 });
  expect(run("off").status).toBe(0);
  expect(existsSync(join(root, ".claude"))).toBe(false);
});

test("Codex gets one launch override only while on", () => {
  expect(run("on").status).toBe(0);
  const cwd = realpathSync(folder);
  const child = run("codex", "exec", "two words", "*");
  expect(child.status).toBe(7);
  expect(child.stdout.trim().split("\n")).toEqual([
    cwd,
    "-c",
    "model_auto_compact_token_limit=200000",
    "exec",
    "two words",
    "*",
  ]);
  expect(run("off").status).toBe(0);
  expect(existsSync(file)).toBe(false);
  expect(run("codex", "exec").stdout).toBe(`${cwd}\nexec\n`);
  expect(existsSync(join(folder, ".codex"))).toBe(false);
});

test("the repository ignore file protects a fresh worker without personal rules", () => {
  git("check-ignore", "-q", ".claude/settings.local.json");
});

test("uses Git metadata only when a different repository lacks an ignore rule", () => {
  writeFileSync(join(folder, ".gitignore"), "keep\n");
  const exclude = join(folder, ".git/info/exclude");
  writeFileSync(exclude, "previous");
  expect(run("on").status).toBe(0);
  expect(run("on").status).toBe(0);
  git("check-ignore", "-q", ".claude/settings.local.json");
  expect(readFileSync(exclude, "utf8")).toBe("previous\n/.claude/settings.local.json\n");
  expect(readFileSync(join(folder, ".gitignore"), "utf8")).toBe("keep\n");
});

function linkedWorker() {
  const main = folder;
  const shared = join(main, ".git/info/exclude");
  const before = readFileSync(shared, "utf8");
  git("-c", "user.name=Sample", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "fixture");
  git("worktree", "add", "-qd", "../linked");
  folder = join(root, "linked");
  return { main, shared, before };
}

test("default linked workers start twice with one shared rule and unchanged parent config", () => {
  const { main, shared, before } = linkedWorker();
  const config = join(main, ".git/config");
  const original = readFileSync(config);
  const first = run("on");
  expect(first.status, first.stderr).toBe(0);
  expect(first.stderr.trim()).toMatch(/^.*shared Git info\/exclude.*$/);
  git("check-ignore", "-q", ".claude/settings.local.json");
  expect(run("on").status).toBe(0);
  expect(run("status").stdout.trim()).toBe("on");
  expect(readFileSync(shared, "utf8")).toBe(before + "/.claude/settings.local.json\n");
  expect(readFileSync(config)).toEqual(original);
  expect(existsSync(join(main, ".claude/settings.local.json"))).toBe(false);
});

test("linked workers with worktree config keep their own exclude and inherit existing rules", () => {
  const { main, shared, before } = linkedWorker();
  const inherited = join(root, "ignore");
  writeFileSync(inherited, "existing\n");
  git("config", "core.excludesFile", inherited);
  git("config", "extensions.worktreeConfig", "true");
  const result = run("on");
  expect(result.status, result.stderr).toBe(0);
  git("check-ignore", "-q", ".claude/settings.local.json");
  git("check-ignore", "-q", "existing");
  expect(readFileSync(shared, "utf8")).toEqual(before);
  folder = main;
  expect(execFileSync("git", ["config", "core.excludesFile"], { cwd: main, env, encoding: "utf8" }).trim()).toBe(
    inherited,
  );
});

test("refuses tracked settings", () => {
  writeFileSync(join(folder, ".gitignore"), "");
  mkdirSync(join(folder, ".claude"));
  writeFileSync(file, "{}");
  git("add", ".claude/settings.local.json");
  writeFileSync(join(folder, ".gitignore"), ".claude/settings.local.json\n");
  expect(run("on").status).toBe(1);
  expect(readFileSync(file, "utf8")).toBe("{}");
});

test("fails closed on malformed settings or symlinks into user settings", () => {
  mkdirSync(join(folder, ".claude"));
  writeFileSync(file, "{bad");
  expect(run("on").status).toBe(1);
  expect(readFileSync(file, "utf8")).toBe("{bad");
  rmSync(file);
  const target = join(root, "settings.json");
  writeFileSync(target, "{}");
  symlinkSync(target, file);
  expect(run("on").status).toBe(1);
  expect(readFileSync(target, "utf8")).toBe("{}");
});

function recipe(name: string) {
  const doc = readFileSync(resolve("skill-plugins/workflow/run-goal/references/orca-workers.md"), "utf8");
  const block = doc.split(`\n# orca-${name}`)[1].split("\n```")[0];
  return block.slice(block.indexOf("\n") + 1);
}

test("prepares before launch and reuses only the profiled Codex terminal", () => {
  const orca = join(root, "orca");
  writeFileSync(join(root, "task"), "Synthetic brief");
  writeFileSync(
    orca,
    `#!/bin/bash
echo "$*" >> "$HOME/trace"
case "$1 $2" in
  "worktree create") printf '{"ok":true,"result":{"worktree":{"path":"%s"}}}' "$worker" ;;
  "terminal create") printf '{"ok":true,"result":{"terminal":{"handle":"sample"}}}' ;;
  "terminal wait") exit 0 ;;
  "orchestration worker-start"|"agent launch") grep -q 200000 "$worker/.claude/settings.local.json" ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  const start = (name: string) =>
    spawnSync("bash", ["-c", `${recipe("stop-line")}\n${recipe(name)}`], {
      cwd: root,
      env: {
        ...env,
        orca,
        worker: folder,
        worker_profile: profile,
        worker_name: "demo",
        writer_worktree: folder,
        implementerModel: "writer",
        implementerEffort: "low",
        plannerModel: "planner",
        plannerEffort: "medium",
        brief: "task",
        review_brief: "review",
        plan_brief: "plan",
      },
      encoding: "utf8",
    });
  for (const name of ["start-writer", "start-planner", "create-implementer", "start-reviewer", "codex-writer"]) {
    const result = start(name);
    expect(result.status, result.stderr).toBe(0);
  }
  const trace = readFileSync(join(root, "trace"), "utf8");
  expect(trace).toContain(`--worktree path:${folder} --agent claude`);
  expect(trace).toContain("worker-profile codex");
  expect(trace).toContain("--terminal sample --spec-file review");
  expect(trace).toContain("--terminal sample --spec-file task");
  writeFileSync(join(folder, ".gitignore"), "!.claude/settings.local.json\n");
  expect(start("start-writer").status).not.toBe(0);
  expect(readFileSync(join(root, "trace"), "utf8").trim().split("\n").at(-1)).toMatch(/^worktree create/);
});
