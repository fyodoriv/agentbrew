import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// #2506: removing a worker workspace must not leave its processes running.
const script = join(process.cwd(), "skill-plugins", "workflow", "run-goal", "scripts", "stop-leftover-processes.sh");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "run-goal-leftover-")));
const root = join(scratch, "workspaces");
const children: ChildProcess[] = [];
const { BASH_ENV: _b, ENV: _e, ...cleanEnv } = process.env;

afterAll(() => {
  for (const c of children) c.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
});

/** A workspace folder with a `sleep` process whose working folder is in it. */
async function worker(name: string, sub = "") {
  const dir = join(root, "repo", name);
  const cwd = join(dir, sub);
  mkdirSync(cwd, { recursive: true });
  const child = spawn("sleep", ["120"], { cwd, stdio: "ignore" });
  children.push(child);
  const exit = new Promise<NodeJS.Signals | null>((done) => child.on("exit", (_code, signal) => done(signal)));
  await new Promise((done) => child.on("spawn", done));
  return { dir, pid: child.pid as number, child, exit };
}

const running = (c: ChildProcess) => c.exitCode === null && c.signalCode === null;

function agentsFile(paths: string[]) {
  const file = join(scratch, "agents.json");
  const agents = [scratch, ...paths].map((p) => ({ state: "done", worktreeId: `repo-id::${p}` }));
  writeFileSync(file, JSON.stringify({ ok: true, result: { agents, truncated: false } }));
  return file;
}

function run(args: string[]) {
  return spawnSync("bash", [script, "--root", root, ...args], { cwd: scratch, encoding: "utf-8", env: cleanEnv });
}

describe("run-goal stop-leftover-processes.sh", () => {
  it("lists in a dry run, then stops only processes of deleted worker workspaces", async () => {
    const gone = await worker("sprint-repo-1");
    const nested = await worker("sprint-repo-2", "sub");
    const alive = await worker("sprint-repo-3");
    const ownerNamed = await worker("my-feature");
    const listed = await worker("sprint-repo-4");
    for (const w of [gone, nested, ownerNamed, listed]) rmSync(w.dir, { recursive: true, force: true });
    const agents = agentsFile([listed.dir]);

    const dry = run(["--agents-file", agents]);
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain(`would stop\t${gone.pid}\t${gone.dir}\n`);
    expect(dry.stdout).toContain(`would stop\t${nested.pid}\t${nested.dir}\n`);
    expect(dry.stdout).toContain("processes\tstoppable=2\n");
    expect(running(gone.child) && running(nested.child)).toBe(true);

    const r = run(["--agents-file", agents, "--go"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("processes\tstopped=2\n");
    expect(await gone.exit).toBe("SIGTERM");
    expect(await nested.exit).toBe("SIGTERM");
    for (const w of [alive, ownerNamed, listed]) expect(running(w.child)).toBe(true);
  });

  it("stops nothing when the agent list cannot be trusted", async () => {
    const gone = await worker("sprint-repo-5");
    rmSync(gone.dir, { recursive: true, force: true });
    const file = join(scratch, "bad.json");
    for (const body of ["not json", '{"ok":false}', '{"ok":true,"result":{"agents":[]}}']) {
      writeFileSync(file, body);
      const r = run(["--agents-file", file, "--go"]);
      expect(r.status).toBe(3);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("stopping nothing");
    }
    expect(running(gone.child)).toBe(true);
  });

  it("stops nothing when the workspaces root is missing", () => {
    const r = spawnSync("bash", [script, "--root", join(scratch, "no-such-root"), "--go"], {
      encoding: "utf-8",
      env: cleanEnv,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("processes\tstopped=0\n");
  });
});
