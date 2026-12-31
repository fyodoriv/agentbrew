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
const small = { disableClaudeAiConnectors: true, skillListingBudgetFraction: 0.003 };
const off = `Artifact ArtifactCheck ArtifactComments ArtifactData AskUserQuestion CronCreate CronDelete CronList
  EnterPlanMode EnterWorktree ExitPlanMode ExitWorktree NotebookEdit PushNotification RemoteTrigger ReportFindings
  SavePlugin ScheduleWakeup SendToProject SendToProjectContext Workflow mcp__claude-artifacts mcp__playwright`.split(
  /\s+/,
);
type Settings = {
  env?: Record<string, string>;
  permissions?: { allow?: string[]; deny?: string[] };
  disableClaudeAiConnectors?: boolean;
  skillListingBudgetFraction?: number;
};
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

test.each(["CLAUDE", "CODEX"])("refuses a %s window smaller than worker startup before writing settings", (host) => {
  const bad = join(root, "small-profile");
  const limit = new RegExp(`^${host}_LIMIT = "\\d+"`, "m");
  const source = readFileSync(profile, "utf8").replace(limit, `${host}_LIMIT = "10000"`);
  writeFileSync(bad, source, { mode: 0o755 });
  const child = spawnSync(bad, ["on", folder], { env, encoding: "utf8" });
  expect(child.status).toBe(1);
  expect(child.stderr).toContain("worker startup");
  expect(existsSync(file)).toBe(false);
  expect(existsSync(join(folder, ".git/agentbrew-worker-profile.json"))).toBe(false);
});

test("restores only managed values after repeated starts and intervening edits", () => {
  mkdirSync(join(folder, ".claude"));
  const old = { env: { [key]: "350000", keep: "yes" }, disableClaudeAiConnectors: false, other: 42 };
  writeFileSync(file, JSON.stringify(old));
  expect(run("status").stdout.trim()).toBe("off");
  expect(run("on").status).toBe(0);
  expect(run("on").status).toBe(0);
  expect(run("status").stdout.trim()).toBe("on");
  const current = JSON.parse(readFileSync(file, "utf8"));
  expect(current).toEqual({ ...old, ...small, env: { ...old.env, [key]: "125000" }, permissions: { deny: off } });
  writeFileSync(file, JSON.stringify({ ...current, later: 1 }));
  expect(run("off").status).toBe(0);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...old, later: 1 });
  expect(run("off").status).toBe(0);
  expect(existsSync(join(root, ".claude"))).toBe(false);
});

const settingsNow = () => JSON.parse(readFileSync(file, "utf8"));
function write(value: object) {
  mkdirSync(join(folder, ".claude"), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}
function olderRecord(before: object) {
  const state = join(folder, ".git/agentbrew-worker-profile.json");
  writeFileSync(state, JSON.stringify({ existed: true, before }));
}

test("keeps earlier deny entries in order and removes only its own", () => {
  write({ permissions: { allow: ["Read"], deny: ["WebSearch", "Workflow"] } });
  expect(run("on").status).toBe(0);
  const first = readFileSync(file, "utf8");
  const deny = ["WebSearch", "Workflow", ...off.filter((tool) => tool !== "Workflow")];
  expect(settingsNow().permissions).toEqual({ allow: ["Read"], deny });
  expect(run("on").status).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(first);
  write({ ...settingsNow(), permissions: { allow: ["Read", "Edit"], deny: [...deny, "Later"] }, later: 1 });
  expect(run("off").status).toBe(0);
  expect(settingsNow()).toEqual({
    permissions: { allow: ["Read", "Edit"], deny: ["WebSearch", "Workflow", "Later"] },
    later: 1,
  });
});

test.each<[string, (data: Settings) => unknown]>([
  ["window", (data) => delete data.env?.[key]],
  ["connectors", (data) => delete data.disableClaudeAiConnectors],
  ["skill text", (data) => delete data.skillListingBudgetFraction],
  ["one deny entry", (data) => data.permissions?.deny?.pop()],
  ["all permissions", (data) => delete data.permissions],
])("reports drift when the managed %s value is gone", (_name, remove) => {
  expect(run("on").status).toBe(0);
  const data = settingsNow();
  remove(data);
  write(data);
  expect(run("status").stdout.trim()).toBe("drift");
  expect(run("on").status).toBe(0);
  expect(run("status").stdout.trim()).toBe("on");
  expect(run("off").status).toBe(0);
  expect(existsSync(file)).toBe(false);
});

test.each([
  ["no own values", {}],
  ["own values", { skillListingBudgetFraction: 0.02, permissions: { deny: ["Workflow"] } }],
])("upgrades a folder that an older helper turned on, with %s", (_name, own) => {
  // The older helper set two values and recorded only their earlier state.
  write({ ...own, env: { [key]: "200000" }, disableClaudeAiConnectors: true });
  olderRecord({ disableClaudeAiConnectors: false });
  expect(run("status").stdout.trim()).toBe("drift");
  expect(run("on").status).toBe(0);
  expect(run("status").stdout.trim()).toBe("on");
  expect(settingsNow().skillListingBudgetFraction).toBe(0.003);
  expect(run("off").status).toBe(0);
  expect(settingsNow()).toEqual({ ...own, disableClaudeAiConnectors: false });
});

test("off on an older record leaves values that the older helper never set", () => {
  const own = { skillListingBudgetFraction: 0.02, permissions: { deny: ["Workflow"] } };
  write({ ...own, env: { [key]: "200000" }, disableClaudeAiConnectors: true });
  olderRecord({});
  expect(run("off").status).toBe(0);
  expect(settingsNow()).toEqual(own);
});

test.each([{ permissions: [] }, { permissions: { deny: "Workflow" } }])("refuses wrong permissions: %j", (bad) => {
  write(bad);
  expect(run("on").status).toBe(1);
  expect(settingsNow()).toEqual(bad);
});

test("Codex gets one launch override only while on", () => {
  expect(run("on").status).toBe(0);
  const cwd = realpathSync(folder);
  const child = run("codex", "exec", "two words", "*");
  expect(child.status).toBe(7);
  expect(child.stdout.trim().split("\n")).toEqual([
    cwd,
    "-c",
    "model_auto_compact_token_limit=100000",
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
  "orchestration worker-start"|"agent launch") grep -q 125000 "$worker/.claude/settings.local.json" ;;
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
