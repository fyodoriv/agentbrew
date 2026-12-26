import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureTree, replayTree } from "./replay.mjs";
import { tasks } from "./tasks.mjs";

const clean = [
  "/usr/bin/env",
  "-i",
  "PATH=/usr/local/bin:/usr/bin:/bin",
  "HOME=/trial/home",
  "CLAUDE_CONFIG_DIR=/trial/config",
  "TMPDIR=/trial/tmp",
];
const failure = "Fresh Claude sign-in failed. Stop. Never copy a stored sign-in.";

function requireSuccess(proc, message = "Isolated worker unavailable") {
  if (proc.status !== 0 || proc.error) throw Error(message);
  return proc.stdout?.trim();
}

// One disposable container per invocation. No host mounts or inherited CLI settings.
export function withWorker(body, spawn = spawnSync) {
  const root = mkdtempSync(join(tmpdir(), "pilot-"));
  const env = {
    PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin",
    HOME: join(root, "home"),
    DOCKER_CONFIG: join(root, "docker"),
    TMPDIR: join(root, "tmp"),
  };
  const docker = (args, options = {}) => spawn("docker", args, { encoding: "utf8", timeout: 30000, ...options, env });
  let id;
  try {
    for (const path of [env.HOME, env.DOCKER_CONFIG, env.TMPDIR]) mkdirSync(path, { mode: 0o700 });
    const created = requireSuccess(
      docker([
        "run",
        "--rm",
        "-d",
        "--pull=never",
        "--read-only",
        "--user",
        "1000:1000",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--tmpfs",
        "/trial:rw,uid=1000,gid=1000,mode=0700",
        "--tmpfs",
        "/tmp:rw,mode=1777",
        "--entrypoint",
        "/bin/sleep",
        "agentbrew-file-trial",
        "7200",
      ]),
    );
    if (!/^[a-f0-9]{64}$/.test(created)) throw Error("Worker did not start");
    id = created;
    const exec = (cwd, args, options = {}, tty = false) =>
      docker(["exec", tty ? "-it" : "-i", "-w", cwd, id, ...clean, ...args], options);
    requireSuccess(exec("/trial", ["mkdir", "-m", "700", "home", "config", "tmp"]));
    requireSuccess(exec("/trial", ["claude", "auth", "login"], { stdio: "inherit", timeout: 300000 }, true), failure);
    const info = loginStatus(exec);
    if (info.configDirectory !== "/trial/config" || info.authMethod !== "claude.ai" || !info.loggedIn)
      throw Error(failure);
    return body((item, i) => attempt(exec, item, i));
  } finally {
    const removed = id ? docker(["rm", "-f", id]) : null;
    rmSync(root, { recursive: true, force: true });
    if (removed) requireSuccess(removed, "Check disposable worker cleanup");
  }
}

function loginStatus(exec) {
  try {
    return JSON.parse(requireSuccess(exec("/trial", ["claude", "auth", "status"]), failure));
  } catch {
    throw Error(failure);
  }
}

function attempt(exec, { task, tools }, i) {
  const [, input, instruction, expected] = tasks.find((t) => t[0] === task);
  const repo = `/trial/repo-${i}`;
  requireSuccess(
    exec(
      "/trial",
      ["sh", "-ec", 'mkdir "$1"; cd "$1"; git init -q --template=; cat > sample.txt; git add sample.txt', "init", repo],
      { input: `${input}\n` },
    ),
  );
  const prompt = `Edit only sample.txt in this folder. ${instruction} End with a newline. Do not create other files.`;
  const start = performance.now();
  const proc = exec(
    repo,
    [
      "claude",
      "-p",
      "--model",
      "sonnet",
      "--effort",
      "medium",
      "--output-format",
      "json",
      "--tools",
      tools,
      "--strict-mcp-config",
      "--safe-mode",
      "--setting-sources",
      "user",
      "--no-session-persistence",
      "--max-turns",
      "12",
      "--permission-mode",
      "acceptEdits",
      "--settings",
      '{"disableAllHooks":true}',
    ],
    { input: prompt, timeout: 180000 },
  );
  const ms = Math.round(performance.now() - start);
  let result;
  try {
    result = JSON.parse(proc.stdout);
  } catch {
    throw Error("No usage report. Stop and check fresh sign-in.");
  }
  if (result.is_error && (result.error === "authentication_failed" || result.api_error_status === 401))
    throw Error(failure);
  let replayed = false;
  try {
    const tree = captureTree(exec, repo);
    replayed = replayTree(tree, `${expected}\n`, result.session_id);
  } catch {
    // A missing snapshot is a failed attempt. Keep its usage for the comparison.
  }
  const pass =
    proc.status === 0 && !proc.error && result.is_error === false && result.subtype === "success" && replayed;
  return { ms, pass, replayed, usage: result.usage, num_turns: result.num_turns };
}
