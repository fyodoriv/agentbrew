import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import yaml from "js-yaml";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "install.sh");
const roots: string[] = [];

/** Temp HOME with existing agent settings, plus stub CLI and launchctl. */
function sandbox(failOn?: "init" | "lint" | "status --ci" | "config set claudePermissions keep", onInit = "") {
  const root = mkdtempSync(join(tmpdir(), "agentbrew-install-"));
  roots.push(root);
  const home = join(root, "home");
  const stubs = join(root, "stubs");
  mkdirSync(join(home, ".claude", "skills", "mine"), { recursive: true });
  mkdirSync(stubs, { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), '{"user":"original"}\n');
  writeFileSync(join(home, ".claude", "skills", "mine", "SKILL.md"), "my skill\n");
  writeFileSync(join(home, ".zshrc"), "# my zshrc\n");
  const log = join(root, "cli.log");
  // Stub agentbrew: init overwrites settings and adds files + a LaunchAgent.
  writeFileSync(
    join(stubs, "agentbrew"),
    `#!/bin/bash
echo "$* AUTO_SYNC=\${AGENTBREW_NO_AUTO_SYNC:-} HOOK=\${AGENTBREW_NO_SHELL_HOOK:-} TELEMETRY=\${AGENTBREW_TELEMETRY:-}" >> "${log}"
[ "$*" = "telemetry ask" ] && echo "STUB CONSENT QUESTION"
if [ "$*" = "config --json" ]; then
  exec node --import tsx --input-type=module -e '
    import { listSettings } from "./src/settings.ts";
    console.log(JSON.stringify({ settings: listSettings() }));
  '
fi
if [ "$1" = init ]; then
  { echo "--- state.yaml at init:"; cat "$HOME/.config/agentbrew/state.yaml" 2>/dev/null; } >> "${log}"
  echo '{"user":"changed"}' > "$HOME/.claude/settings.json"
  mkdir -p "$HOME/.config/opencode/commands" "$HOME/.gemini/commands"
  echo cmd > "$HOME/.config/opencode/commands/agentbrew.md"
  echo cmd > "$HOME/.gemini/commands/agentbrew.toml"
  mkdir -p "$HOME/.config/agentbrew" "$HOME/Library/LaunchAgents"
  echo state > "$HOME/.config/agentbrew/state.yaml"
  echo plist > "$HOME/Library/LaunchAgents/com.agentbrew.check.plist"
  echo 'source hook' >> "$HOME/.zshrc"
  ${onInit || ":"}
fi
[ "$1" = "${failOn ?? "none"}" ] && exit 1
[ "$*" = "${failOn ?? "none"}" ] && exit 1
exit 0
`,
  );
  writeFileSync(join(stubs, "launchctl"), `#!/bin/bash\necho "launchctl $*" >> "${log}"\n`);
  chmodSync(join(stubs, "agentbrew"), 0o755);
  chmodSync(join(stubs, "launchctl"), 0o755);
  // The account home is a folder that is not the scratch HOME, so tests never
  // wait on the user directory lookup (Open Directory on macOS).
  const accountHome = join(root, "account-home");
  mkdirSync(accountHome);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    AGENTBREW_INSTALL_ACCOUNT_HOME: accountHome,
    XDG_STATE_HOME: join(home, ".local", "state"),
    PATH: `${stubs}:${process.env.PATH}`,
    AGENTBREW_INSTALL_CLI: join(stubs, "agentbrew"),
    AGENTBREW_INSTALL_BIN_DIR: join(home, ".local", "bin"),
  };
  // A host BASH_ENV can put real tools before the launchctl stub on PATH.
  delete env.BASH_ENV;
  delete env.ENV;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.XDG_CONFIG_HOME;
  const runEnv = (runEnvVars: NodeJS.ProcessEnv, ...args: string[]) =>
    spawnSync("bash", [SCRIPT, ...args], { env: runEnvVars, encoding: "utf-8" });
  const run = (...args: string[]) => runEnv(env, ...args);
  return { root, home, log, run, env, runEnv };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("scripts/install.sh", () => {
  it("plan explains the steps, the prerequisites, the backup, and the choices, and changes nothing", () => {
    const { home, run } = sandbox();
    const result = run("plan");
    expect(result.status).toBe(0);
    for (const text of [
      "What you need",
      "What will happen",
      "Back up your current agent settings",
      "restores the backup automatically",
      "Your choices",
    ]) {
      expect(result.stdout).toContain(text);
    }
    expect(existsSync(join(home, ".local", "state", "agentbrew"))).toBe(false);
  });

  it("plan lists what the recommended set changes in Claude Code, with computed numbers", () => {
    const repo = join(import.meta.dirname, "..");
    const manifest = yaml.load(readFileSync(join(repo, "hooks", "manifest.yaml"), "utf-8")) as {
      hooks: Array<{ agents?: string[]; defaultEnabled?: boolean }>;
    };
    const hookCount = manifest.hooks.filter(
      (h) => h.defaultEnabled !== false && (h.agents ?? []).includes("claude-code"),
    ).length;
    const catalog = yaml.load(readFileSync(join(repo, "src", "catalog.yaml"), "utf-8")) as {
      rules: Array<{ recommended?: boolean; content?: string }>;
    };
    const bytes =
      Buffer.byteLength(readFileSync(join(repo, "templates", "AGENTS.md"), "utf-8")) +
      catalog.rules.filter((r) => r.recommended).reduce((n, r) => n + Buffer.byteLength(r.content ?? ""), 0);
    const kb = Math.round(bytes / 1024);

    const { run } = sandbox();
    const result = run("plan");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`adds ${hookCount} hooks`);
    expect(result.stdout).toMatch(/\/goal.*blocks file edits until/s);
    expect(result.stdout).toMatch(/retro before it stops/);
    expect(result.stdout).toContain(`about ${kb} KB`);
    expect(result.stdout).toContain("bypassPermissions");
    expect(result.stdout).toContain("--keep-claude-permissions");
  });

  it("run --keep-claude-permissions saves claudePermissions keep with `agentbrew config set` before init", () => {
    const { home, log, run } = sandbox();
    mkdirSync(join(home, ".config", "agentbrew"), { recursive: true });
    writeFileSync(join(home, ".config", "agentbrew", "state.yaml"), "skillInstallMode: native\n");
    const result = run("run", "--yes", "--keep-claude-permissions");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const calls = readFileSync(log, "utf-8");
    const setAt = calls.indexOf("config set claudePermissions keep");
    expect(setAt, calls).toBeGreaterThanOrEqual(0);
    expect(setAt).toBeLessThan(calls.indexOf("\ninit"));
    // The installer no longer edits state.yaml by hand: the CLI owns every setting.
    const atInit = calls.split("--- state.yaml at init:")[1] ?? "";
    expect(atInit).toContain("skillInstallMode: native");
    expect(atInit).not.toContain("claudePermissions");
  });

  it("the installer and the README change settings only through `agentbrew config set`", () => {
    const script = readFileSync(SCRIPT, "utf-8");
    expect(script).not.toMatch(/claudePermissions: keep/);
    const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf-8");
    expect(readme).not.toMatch(/skillInstallMode: native/);
  });

  it("restores the backup when `config set claudePermissions keep` fails", () => {
    const { home, run } = sandbox("config set claudePermissions keep");
    const result = run("run", "--yes", "--keep-claude-permissions");
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("Restored your settings");
    expect(readFileSync(join(home, ".claude", "settings.json"), "utf-8")).toBe('{"user":"original"}\n');
  });

  describe("Node.js check", () => {
    const enginesMin = (
      JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf-8")).engines.node as string
    )
      .replace(/^>=\s*/, "")
      .split(".")
      .slice(0, 2)
      .join(".");

    /** Runs `plan` with a stub `node` that reports `version`, installed at `nodeDir` under a temp root. */
    function planWithNode(version: string, nodeDir: string) {
      const { env: base, runEnv } = sandbox();
      const root = mkdtempSync(join(tmpdir(), "agentbrew-node-"));
      roots.push(root);
      const bin = join(root, nodeDir);
      mkdirSync(bin, { recursive: true });
      // Acts like `node --version` and `node -p process.versions.node[.split(".")[0]]`.
      writeFileSync(
        join(bin, "node"),
        `#!/bin/bash
case "$1 $2" in
  --version*|-v*) echo v${version} ;;
  *split*) echo ${version.split(".")[0]} ;;
  *) echo ${version} ;;
esac
`,
      );
      chmodSync(join(bin, "node"), 0o755);
      const env: NodeJS.ProcessEnv = { ...base, PATH: `${bin}:${base.PATH}` };
      // BASH_ENV/ENV startup files can put the real node back in front of the stub.
      for (const key of [
        "BASH_ENV",
        "ENV",
        "VOLTA_HOME",
        "FNM_DIR",
        "FNM_MULTISHELL_PATH",
        "NVM_DIR",
        "MISE_DATA_DIR",
      ]) {
        delete env[key];
      }
      return runEnv(env, "plan");
    }

    it("names the old version, the real minimum from package.json, and the fix for the version manager", () => {
      expect(enginesMin).toBe("20.11");
      const cases: Array<[string, string]> = [
        [".volta/bin", "volta install node@22"],
        [".local/share/fnm/node-versions/v18.20.4/installation/bin", "fnm install 22"],
        [".nvm/versions/node/v18.20.4/bin", "nvm install 22"],
        [".local/share/mise/installs/node/18.20.4/bin", "mise use -g node@22"],
      ];
      for (const [dir, fix] of cases) {
        const result = planWithNode("18.20.4", dir);
        expect(result.stdout, dir).toContain(`Node.js 18 found; ${enginesMin}+ needed`);
        expect(result.stdout, dir).toContain(fix);
        expect(result.stdout, dir).not.toContain("is missing");
      }
    });

    it("shows major.minor when the major matches but the minor is too old", () => {
      const result = planWithNode("20.5.1", "opt/node/bin");
      expect(result.stdout).toContain(`Node.js 20.5 found; ${enginesMin}+ needed`);
    });

    it("passes a new enough Node.js", () => {
      const result = planWithNode("22.3.0", ".volta/bin");
      expect(result.stdout).toContain("✓ git, Node.js 22");
      expect(result.stdout).not.toContain("+ needed");
    });
  });

  it("refuses to run without --yes, so the user always sees the plan first", () => {
    const { run } = sandbox();
    const result = run("run");
    expect(result.status).toBe(2);
    expect(result.stdout).toContain("--yes");
  });

  it("backs up, sets up with the user's answers, heals, verifies, and suggests a fork PR", () => {
    const { home, log, run } = sandbox();
    const result = run("run", "--yes", "--no-auto-repair", "--no-shell-hook", "--no-recommended");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const calls = readFileSync(log, "utf-8");
    expect(calls).toContain("init --skip-install AUTO_SYNC=1 HOOK=1");
    // The "no repair job" answer is saved before init, so init and later runs honor it.
    expect(calls).toContain("config set autoRepair off");
    expect(calls.indexOf("config set autoRepair off")).toBeLessThan(calls.indexOf("init --skip-install"));
    expect(calls).toContain("status --fix");
    expect(calls).toContain("lint");
    // The doctor runs after lint; the telemetry question follows, then the one install event.
    const tail = calls.trim().split("\n");
    expect(tail.at(-3)).toMatch(/^status --ci /);
    expect(tail.at(-2)).toMatch(/^telemetry ask .*TELEMETRY=$/);
    expect(tail.at(-1)).toMatch(/^telemetry record-install --ms \d+ --ok /);
    expect(calls.match(/record-install/g)).toHaveLength(1);
    // The installer adds no heading of its own: with no project key the CLI prints nothing, and so does the installer.
    expect(result.stdout).toMatch(/STUB CONSENT QUESTION\n\n== Done/);
    expect(result.stdout).not.toMatch(/One question|performance numbers/i);
    expect(result.stdout).toContain("agentbrew contribute");
    expect(result.stdout).toContain("add a test and update the docs");
    const backups = spawnSync("ls", [join(home, ".local", "state", "agentbrew", "install-backups")], {
      encoding: "utf-8",
    });
    expect(backups.stdout.trim()).toMatch(/^\d{8}-\d{6}$/);
  });

  it("--no-telemetry answers no through the CLI without a question; a failed install asks nothing", () => {
    const { log, run } = sandbox();
    const result = run("run", "--yes", "--no-telemetry");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    // The question call carries the opt-out in its env; the install event has no number but ms and the ok flag.
    const tail = readFileSync(log, "utf-8").trim().split("\n");
    expect(tail.at(-2)).toMatch(/^telemetry ask .*TELEMETRY=0$/);
    expect(tail.at(-1)).toMatch(/^telemetry record-install --ms \d+ --ok /);
    const failed = sandbox("lint");
    expect(failed.run("run", "--yes").status).toBe(1);
    expect(readFileSync(failed.log, "utf-8")).not.toContain("telemetry ask");
    expect(readFileSync(failed.log, "utf-8")).not.toContain("record-install");
    const plan = run("plan").stdout;
    expect(plan).toContain("Share anonymous performance numbers?");
    expect(plan).toContain("--no-telemetry");
    expect(plan).toContain("Nothing is sent unless you say yes");
  });

  it("an install whose final status check finds drift records the event without --ok", () => {
    const { log, run } = sandbox("status --ci");
    const result = run("run", "--yes");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const last = readFileSync(log, "utf-8").trim().split("\n").at(-1);
    expect(last).toMatch(/^telemetry record-install --ms \d+ /);
    expect(last).not.toContain("--ok");
  });

  it("a re-run of the installer on the same machine records no second install event", () => {
    const { log, run } = sandbox();
    expect(run("run", "--yes").status).toBe(0);
    const second = run("run", "--yes");
    expect(second.status, second.stdout + second.stderr).toBe(0);
    // The time of a re-run is not a first-install time: it would pull the median down.
    expect(readFileSync(log, "utf-8").match(/record-install/g)).toHaveLength(1);
  });

  it("a yes to the repair job saves autoRepair on before init, undoing an earlier no", () => {
    const { log, run } = sandbox();
    const result = run("run", "--yes");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const calls = readFileSync(log, "utf-8");
    expect(calls).toContain("config set autoRepair on");
    expect(calls.indexOf("config set autoRepair on")).toBeLessThan(calls.indexOf("init "));
  });

  it("keeps the saved repair answer with a quoted YAML key", () => {
    const { home, log, run } = sandbox();
    const state = join(home, ".config", "agentbrew", "state.yaml");
    mkdirSync(dirname(state), { recursive: true });
    writeFileSync(state, '"autoRepair": "off"\n');
    const result = run("run", "--yes");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(log, "utf-8")).not.toContain("config set autoRepair");
    expect(result.stdout).toContain("Background repair: your saved answer (off) stays.");
  });

  it.each(["false", "OFF", "nO", "unexpected"])("keeps repair off and finishes setup for %s", (value) => {
    const { home, log, run } = sandbox();
    const state = join(home, ".config", "agentbrew", "state.yaml");
    mkdirSync(dirname(state), { recursive: true });
    writeFileSync(state, `autoRepair: ${value}\n`);
    const result = run("run", "--yes");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const calls = readFileSync(log, "utf8");
    expect(calls).not.toContain("config set autoRepair");
    expect(calls).toContain("init AUTO_SYNC=1");
    const warnings = result.stderr.split("\n").filter((line) => line.includes("agentbrew config set autoRepair"));
    if (value === "unexpected") {
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("agentbrew config set autoRepair off");
      expect(warnings[0]).not.toContain(value);
    } else expect(warnings).toEqual([]);
  });

  it("a repeat run keeps an earlier no to the repair job, and --auto-repair undoes it", () => {
    const { home, log, run } = sandbox();
    const state = join(home, ".config", "agentbrew", "state.yaml");
    mkdirSync(dirname(state), { recursive: true });
    writeFileSync(state, "autoRepair: 'off'\n");
    const result = run("run", "--yes");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(log, "utf-8")).not.toContain("config set autoRepair");
    writeFileSync(state, "autoRepair: 'off'\n");
    expect(run("run", "--yes", "--auto-repair").status).toBe(0);
    expect(readFileSync(log, "utf-8")).toContain("config set autoRepair on");
  });

  it("restores the exact previous settings by itself when verification fails", () => {
    const { home, log, run } = sandbox("lint");
    const result = run("run", "--yes");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Critical error during verification");
    expect(result.stdout).toContain("Restored your settings");
    expect(readFileSync(join(home, ".claude", "settings.json"), "utf-8")).toBe('{"user":"original"}\n');
    expect(readFileSync(join(home, ".zshrc"), "utf-8")).toBe("# my zshrc\n");
    expect(readFileSync(join(home, ".claude", "skills", "mine", "SKILL.md"), "utf-8")).toBe("my skill\n");
    // Command copies sync wrote for other agents go too.
    expect(existsSync(join(home, ".config", "opencode", "commands"))).toBe(false);
    expect(existsSync(join(home, ".gemini", "commands"))).toBe(false);
    expect(existsSync(join(home, ".config", "agentbrew"))).toBe(false);
    expect(existsSync(join(home, "Library", "LaunchAgents", "com.agentbrew.check.plist"))).toBe(false);
    // launchd is per user: a scratch HOME restore removes the plist but never boots out a job.
    expect(readFileSync(log, "utf-8")).not.toContain("launchctl bootout");
  });

  it("a restore boots out the new job only when HOME is the account's own home (stubbed launchctl)", () => {
    const { home, log, env, runEnv } = sandbox("lint");
    const result = runEnv({ ...env, AGENTBREW_INSTALL_ACCOUNT_HOME: home }, "run", "--yes");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Restored your settings");
    expect(readFileSync(log, "utf-8")).toMatch(/^launchctl bootout gui\/\d+ .*com\.agentbrew\.check\.plist$/m);
    expect(existsSync(join(home, "Library", "LaunchAgents", "com.agentbrew.check.plist"))).toBe(false);
  });

  it("a restore still finishes and never calls launchctl when the account lookup fails", () => {
    const { home, log, env, runEnv } = sandbox("lint");
    const result = runEnv({ ...env, AGENTBREW_INSTALL_ACCOUNT_HOME: "" }, "run", "--yes");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Restored your settings");
    expect(readFileSync(join(home, ".claude", "settings.json"), "utf-8")).toBe('{"user":"original"}\n');
    expect(existsSync(join(home, "Library", "LaunchAgents", "com.agentbrew.check.plist"))).toBe(false);
    expect(readFileSync(log, "utf-8")).not.toContain("launchctl");
  });

  it("restores on a failed setup too, and `restore` undoes a finished install by hand", () => {
    const failed = sandbox("init");
    expect(failed.run("run", "--yes").status).toBe(1);
    expect(readFileSync(join(failed.home, ".claude", "settings.json"), "utf-8")).toBe('{"user":"original"}\n');

    const ok = sandbox();
    expect(ok.run("run", "--yes").status).toBe(0);
    expect(readFileSync(join(ok.home, ".claude", "settings.json"), "utf-8")).toBe('{"user":"changed"}\n');
    expect(ok.run("restore").status).toBe(0);
    expect(readFileSync(join(ok.home, ".claude", "settings.json"), "utf-8")).toBe('{"user":"original"}\n');
  });

  it("run measures the agent setup before it changes anything, and saves the outcome", () => {
    const { home, run } = sandbox();
    expect(run("run", "--yes").status).toBe(0);
    const receipt = JSON.parse(
      readFileSync(join(home, ".local", "state", "agentbrew", "install-receipt.json"), "utf-8"),
    );
    // The sandbox had one skill and a settings.json without defaultMode or hooks.
    expect(receipt.before).toMatchObject({ claude_skills: 1, claude_hooks: 0, claude_permissions: "default" });
    expect(receipt.before.claude_md_bytes).toBe(0);
    // Measured before init added the com.agentbrew.check LaunchAgent.
    expect(receipt.before.launchagents).toBe(0);
    expect(receipt.run.ok).toBe(true);
    expect(typeof receipt.run.seconds).toBe("number");
  });

  it("a failed install records the failed step, and a rerun keeps the first before", () => {
    const { home, run } = sandbox("init");
    expect(run("run", "--yes").status).toBe(1);
    const path = join(home, ".local", "state", "agentbrew", "install-receipt.json");
    const first = JSON.parse(readFileSync(path, "utf-8"));
    expect(first.run).toMatchObject({ ok: false, failed_step: "agent setup (agentbrew init)" });
    mkdirSync(join(home, ".claude", "skills", "added-later"), { recursive: true });
    run("run", "--yes");
    const second = JSON.parse(readFileSync(path, "utf-8"));
    expect(second.before).toEqual(first.before);
  });

  it("gains compares the receipt with now and says when there is none", () => {
    const { run } = sandbox();
    expect(run("gains").stdout).toMatch(/No install receipt yet/);
    expect(run("run", "--yes").status).toBe(0);
    const out = run("gains").stdout;
    expect(out).toMatch(/Metric +Before +Now/);
    expect(out).toMatch(/Claude skills +1 +1/);
    expect(out).toMatch(/LaunchAgents +0 +1/);
    expect(out).toMatch(/Time to configured: \d+ s/);
  });

  it("a restore brings back the files of every supported agent, byte for byte", () => {
    type Agent = Record<string, unknown> & {
      mcpConfigVscodeExt?: { extensionId: string; filename: string };
      modelConfig?: { file: string };
      mcpPermissionsConfig?: { file: string };
    };
    const definitions = readFileSync(join(import.meta.dirname, "core", "agents.yaml"), "utf-8");
    const code = process.platform === "darwin" ? "~/Library/Application Support/Code/User" : "~/.config/Code/User";
    const orca = "~/Library/Application Support/orca";
    const paths = new Set<string>([
      "~/.aider.conf.yml",
      "~/.config/opencode/plugin/claude-hooks.js",
      "~/.config/mcpm/servers.json",
      `${orca}/codex-runtime-home/home/config.toml`,
      `${orca}/codex-accounts/one/home/AGENTS.md`,
    ]);
    for (const agent of yaml.load(definitions) as Agent[]) {
      for (const key of ["rulesFile", "mcpConfig", "hooksFile"]) {
        if (typeof agent[key] === "string") paths.add(agent[key]);
      }
      for (const key of ["skillsDir", "commandsDir", "agentsDir"]) {
        if (typeof agent[key] === "string") paths.add(`${agent[key]}/mine.md`);
      }
      for (const file of [agent.modelConfig?.file, agent.mcpPermissionsConfig?.file]) if (file) paths.add(file);
      const ext = agent.mcpConfigVscodeExt;
      if (ext) paths.add(`${code}/globalStorage/${ext.extensionId}/settings/${ext.filename}`);
      if (agent.mcpConfigVscodeMcp) paths.add(`${code}/mcp.json`);
    }
    // Not there before the install: init makes it, the restore moves it away.
    const made = "~/.kimi-code/mcp.json";
    expect(paths.delete(made)).toBe(true);
    const { root, home, run } = sandbox(
      undefined,
      `while IFS= read -r p; do mkdir -p "$(dirname "$HOME/$p")"; echo changed > "$HOME/$p"; done < "$HOME/../touch.txt"`,
    );
    const rels = [...paths].map((path) => path.slice(2));
    for (const rel of rels) {
      mkdirSync(dirname(join(home, rel)), { recursive: true });
      writeFileSync(join(home, rel), `original ${rel}\n`);
    }
    writeFileSync(join(root, "touch.txt"), [...rels, made.slice(2)].map((rel) => `${rel}\n`).join(""));

    expect(run("run", "--yes").status).toBe(0);
    expect(readFileSync(join(home, ".config", "goose", "config.yaml"), "utf-8")).toBe("changed\n");
    const restored = run("restore");
    expect(restored.status, restored.stdout + restored.stderr).toBe(0);

    const changed = rels.filter((rel) => {
      const file = join(home, rel);
      return !existsSync(file) || readFileSync(file, "utf-8") !== `original ${rel}\n`;
    });
    expect(changed).toEqual([]);
    expect(existsSync(join(home, made.slice(2)))).toBe(false);
    expect(restored.stdout).toContain("moved to");
  });

  it("the README one-line install installs, and pasting it again updates", () => {
    const { root, env } = sandbox();
    const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf-8");
    const line = readme.match(/```bash\n(.*)\n```/)?.[1] ?? "";
    // Stub git: a clone copies the real installer; a second clone fails like git does.
    writeFileSync(
      join(root, "stubs", "git"),
      `#!/bin/bash
if [ "$1" = clone ]; then
  [ -e "$3" ] && { echo "fatal: destination path '$3' already exists" >&2; exit 128; }
  mkdir -p "$3/.git" && cd "${join(import.meta.dirname, "..")}" || exit 1
  for f in scripts/install.sh package.json src/core/agents.yaml src/catalog.yaml templates/AGENTS.md hooks/manifest.yaml; do
    mkdir -p "$3/$(dirname "$f")" && cp "$f" "$3/$f"
  done
fi
[ "$3" = pull ] && echo 'echo NEW-RELEASE' >> "$2/scripts/install.sh"
exit 0
`,
    );
    chmodSync(join(root, "stubs", "git"), 0o755);
    for (const paste of ["first", "second"]) {
      const result = spawnSync("bash", ["-c", line], { env, encoding: "utf-8" });
      expect(result.status, `${paste} paste: ${result.stdout}${result.stderr}`).toBe(0);
      expect(result.stdout).toContain("agentbrew is installed");
      // Only the second paste pulls, and it runs what the pull brought.
      expect(result.stdout.includes("NEW-RELEASE"), `${paste} paste`).toBe(paste === "second");
    }
  });

  it("keeps the install when lint only finds problems in the person's own files", () => {
    const { root, run } = sandbox();
    // Plain lint fails on such a file; only the own-content mode passes.
    const stub = join(root, "stubs", "agentbrew");
    writeFileSync(
      stub,
      readFileSync(stub, "utf-8").replace("#!/bin/bash\n", '#!/bin/bash\n[ "$*" = lint ] && exit 1\n'),
    );
    const result = run("run", "--yes");
    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).not.toContain("Critical error");
  });

  /** A Claude folder outside HOME, with settings of the person's own. */
  function claudeOutsideHome(failOn?: "lint") {
    const onInit = 'echo changed > "$CLAUDE_CONFIG_DIR/settings.json"; echo new > "$CLAUDE_CONFIG_DIR/CLAUDE.md"';
    const box = sandbox(failOn, onInit);
    const outside = join(box.root, "elsewhere");
    mkdirSync(outside);
    writeFileSync(join(outside, "settings.json"), "original\n");
    const run = (...args: string[]) => box.runEnv({ ...box.env, CLAUDE_CONFIG_DIR: outside }, ...args);
    return { run, outside };
  }

  it("a failed install restores agent files that an override puts outside HOME", () => {
    const { run, outside } = claudeOutsideHome("lint");
    const result = run("run", "--yes");
    expect(result.status, result.stdout).toBe(1);
    expect(result.stdout).toContain("back to how it was");
    expect(readFileSync(join(outside, "settings.json"), "utf-8")).toBe("original\n");
    expect(existsSync(join(outside, "CLAUDE.md"))).toBe(false);
  });

  it("`restore` also undoes a finished install outside HOME", () => {
    const { run, outside } = claudeOutsideHome();
    expect(run("run", "--yes").status).toBe(0);
    const restored = run("restore");
    expect(restored.status, restored.stdout + restored.stderr).toBe(0);
    expect(readFileSync(join(outside, "settings.json"), "utf-8")).toBe("original\n");
    expect(existsSync(join(outside, "CLAUDE.md"))).toBe(false);
  });

  it("a restore brings back the content behind a linked file, folder and parent folder", () => {
    const { root, home, run } = sandbox(
      undefined,
      `echo changed >> "$HOME/.zshrc"; echo changed > "$HOME/.codex/config.toml"; echo new > "$HOME/.claude/commands/new.md"; echo new > "$HOME/.bashrc"`,
    );
    const dotfiles = join(root, "dotfiles");
    mkdirSync(join(dotfiles, "commands"), { recursive: true });
    mkdirSync(join(dotfiles, "codex"));
    writeFileSync(join(dotfiles, "zshrc"), "# linked zshrc\n");
    writeFileSync(join(dotfiles, "commands", "mine.md"), "my command\n");
    writeFileSync(join(dotfiles, "codex", "config.toml"), "# mine\n");
    rmSync(join(home, ".zshrc"));
    symlinkSync("../dotfiles/zshrc", join(home, ".zshrc"));
    symlinkSync(join(dotfiles, "commands"), join(home, ".claude", "commands"));
    symlinkSync(join(dotfiles, "codex"), join(home, ".codex"));
    symlinkSync(join(dotfiles, "bashrc"), join(home, ".bashrc"));

    expect(run("run", "--yes").status).toBe(0);
    const restored = run("restore");
    expect(restored.status, restored.stdout + restored.stderr).toBe(0);

    expect(readlinkSync(join(home, ".zshrc"))).toBe("../dotfiles/zshrc");
    expect(readlinkSync(join(home, ".codex"))).toBe(join(dotfiles, "codex"));
    expect(readFileSync(join(dotfiles, "zshrc"), "utf-8")).toBe("# linked zshrc\n");
    expect(readFileSync(join(dotfiles, "codex", "config.toml"), "utf-8")).toBe("# mine\n");
    expect(readdirSync(join(dotfiles, "commands"))).toEqual(["mine.md"]);
    // The link had no file behind it before the install.
    expect(existsSync(join(dotfiles, "bashrc"))).toBe(false);
  });

  const backupRoot = (home: string) => join(home, ".local", "state", "agentbrew", "install-backups");

  it("keeps edits to a linked file under set-aside when restoring its original contents", () => {
    const { root, home, run } = sandbox();
    const target = join(root, "zshrc");
    writeFileSync(target, "original\n");
    rmSync(join(home, ".zshrc"));
    symlinkSync(target, join(home, ".zshrc"));
    expect(run("run", "--yes").status).toBe(0);
    writeFileSync(target, "new edit\n");

    expect(run("restore").status).toBe(0);
    expect(readlinkSync(join(home, ".zshrc"))).toBe(target);
    expect(readFileSync(target, "utf8")).toBe("original\n");
    const [backup = ""] = readdirSync(backupRoot(home));
    const aside = join(backupRoot(home), backup, "set-aside");
    const [first = ""] = readdirSync(aside);
    const targets = join(aside, first, "link-targets");
    expect(readdirSync(targets).map((file) => readFileSync(join(targets, file), "utf8"))).toContain("new edit\n");
  });

  it("a restore keeps a command added after the backup below set-aside", () => {
    const { home, run } = sandbox();
    const commands = join(home, ".claude", "commands");
    mkdirSync(commands);
    writeFileSync(join(commands, "mine.md"), "my command\n");
    expect(run("run", "--yes").status).toBe(0);
    writeFileSync(join(commands, "added.md"), "added later\n");

    const restored = run("restore");
    expect(restored.status, restored.stdout + restored.stderr).toBe(0);
    expect(readdirSync(commands)).toEqual(["mine.md"]);
    const [backup = ""] = readdirSync(backupRoot(home));
    const aside = join(backupRoot(home), backup, "set-aside");
    const [first = ""] = readdirSync(aside);
    expect(readFileSync(join(aside, first, ".claude", "commands", "added.md"), "utf-8")).toBe("added later\n");
  });

  it("only the user can read the backup folders, also in a root that exists already", () => {
    const { home, run } = sandbox();
    mkdirSync(backupRoot(home), { recursive: true });
    chmodSync(backupRoot(home), 0o755);
    expect(run("run", "--yes").status).toBe(0);
    const folders = [backupRoot(home), ...readdirSync(backupRoot(home)).map((id) => join(backupRoot(home), id))];
    expect(folders.map((folder) => statSync(folder).mode & 0o777)).toEqual([0o700, 0o700]);
  });

  it("two backups in one second stay apart, and restore takes the newer one", () => {
    const { root, home, run } = sandbox();
    // A clock that stands still for the backup name only.
    writeFileSync(
      join(root, "stubs", "date"),
      `#!/bin/bash\n[ "$*" = "+%Y%m%d-%H%M%S" ] && { echo 20260101-000000; exit 0; }\nexec /bin/date "$@"\n`,
    );
    chmodSync(join(root, "stubs", "date"), 0o755);
    const settings = join(home, ".claude", "settings.json");
    expect(run("run", "--yes").status).toBe(0);
    writeFileSync(settings, '{"user":"second"}\n');
    expect(run("run", "--yes").status).toBe(0);

    expect(readdirSync(backupRoot(home)).sort()).toEqual(["20260101-000000", "20260101-000000-02"]);
    expect(run("restore").status).toBe(0);
    expect(readFileSync(settings, "utf-8")).toBe('{"user":"second"}\n');
  });
});
