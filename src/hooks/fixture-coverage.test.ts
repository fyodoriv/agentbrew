import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const runner = resolve(import.meta.dirname, "../../scripts/run-hook-fixtures.sh");
const roots: string[] = [];

function repoWith(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "agentbrew-fixture-gate-"));
  roots.push(root);
  mkdirSync(join(root, "hooks", "checks"), { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(root, "hooks", "checks", name), body);
  }
  return root;
}

function run(root: string, hosted = false, overrides: NodeJS.ProcessEnv = {}) {
  return spawnSync("bash", [runner, root], {
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_ACTIONS: hosted ? "true" : "false",
      RUNNER_ENVIRONMENT: hosted ? "github-hosted" : "",
      RUNNER_OS: hosted ? "Linux" : "",
      HOOK_FIXTURES_HOST_ENV: "0",
      BASH_ENV: "",
      ENV: "",
      ...overrides,
    },
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("hook fixture coverage gate", () => {
  it("fails and names the fixture when a check script has no .test.sh", () => {
    const root = repoWith({ "foo.sh": "#!/bin/bash\n", "bar.sh": "#!/bin/bash\n", "bar.test.sh": "exit 0\n" });

    const result = run(root);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("hooks/checks/foo.test.sh");
    expect(result.stderr).not.toContain("hooks/checks/bar.test.sh");
  });

  it.runIf(process.platform === "darwin")("runs fixtures like a stock Mac: /bin/bash 3.2, empty HOME, Apple jq", () => {
    const root = repoWith({
      "foo.sh": "#!/bin/bash\n",
      "foo.test.sh":
        'echo "bash=$BASH_VERSION"\necho "home=$HOME"\necho "bash-on-path=$(command -v bash)"\necho "jq=$(readlink "$(command -v jq)")"\n[ -z "$(ls -A "$HOME")" ] || exit 7\n',
    });

    const result = run(root);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/bash=3\.2\./);
    expect(result.stdout).not.toContain(`home=${process.env.HOME}\n`);
    expect(result.stdout).toMatch(/bash-on-path=.*\/bin\/bash/);
    expect(result.stdout).toContain("jq=/usr/bin/jq");
  });

  it("runs hooks/lib fixtures and fails when one fails (agentbrew#1787)", () => {
    const root = repoWith({ "foo.sh": "#!/bin/bash\n", "foo.test.sh": "exit 0\n" });
    mkdirSync(join(root, "hooks", "lib"));
    writeFileSync(join(root, "hooks", "lib", "good.test.sh"), "echo lib-good-ran\n");

    const passing = run(root);

    expect(passing.status, passing.stderr).toBe(0);
    expect(passing.stdout).toContain("lib-good-ran");
    expect(passing.stdout).toContain("✓ hooks/lib/good.test.sh");

    writeFileSync(join(root, "hooks", "lib", "bad.test.sh"), "echo lib-bad-ran\nexit 1\n");

    const failing = run(root);

    expect(failing.status).not.toBe(0);
    expect(failing.stdout).toContain("→ hooks/lib/bad.test.sh");
    expect(failing.stdout).not.toContain("✓ hooks/lib/bad.test.sh");
    expect(failing.stdout).not.toContain("all passed");
  });

  it("keeps later failures visible when a serial fixture drains stdin", () => {
    const root = repoWith({
      "session-memory-profile.test.sh": "cat >/dev/null\n",
      "z.test.sh": "exit 1\n",
    });
    for (const result of [run(root), run(root, true), run(root, false, { HOOK_FIXTURES_HOST_ENV: "1" })]) {
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout).toContain("✓ hooks/checks/session-memory-profile.test.sh");
      expect(result.stdout).toContain("→ hooks/checks/z.test.sh");
      expect(result.stdout).not.toContain("all passed");
    }
  });

  it("names an unstarted fixture even when its worker exits successfully", () => {
    const root = repoWith({
      "a.test.sh": "exit 0\n",
      "b.test.sh": "exit 0\n",
      "c.test.sh": "exit 0\n",
    });
    // End the first worker immediately after it records a successful first file.
    const startup = join(root, "stop-worker.sh");
    writeFileSync(startup, 'touch() { command touch "$@" || exit 1; if [[ "$1" == */0.ok ]]; then exit 0; fi; }\n');
    const result = run(root, true, { BASH_ENV: startup });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("✓ hooks/checks/a.test.sh");
    expect(result.stdout).toContain("✓ hooks/checks/b.test.sh");
    expect(result.stderr).toContain("hooks/checks/c.test.sh failed or did not finish");
    expect(result.stdout).not.toContain("all passed");
  });

  it("passes when every check script has a fixture", () => {
    const covered = repoWith({ "foo.sh": "#!/bin/bash\n", "foo.test.sh": "exit 0\n" });
    expect(run(covered).status).toBe(0);

    // The peers must overlap. A timed fixture between them must run alone.
    const peer = (name: string, other: string) => `
      set -eu
      cd "$(dirname "$0")"
      printf '%s\\n' "$HOME" "$TMPDIR" "$HOOK_DECISIONS_LOG" > "${name}.paths"
      touch "${name}.active"
      for i in {1..100}; do [ ! -e "${other}.paths" ] || break; sleep 0.05; done
      test -s "${other}.paths"
      test ! -e timed.active
      rm "${name}.active"
    `;
    const root = repoWith({
      "a.test.sh": peer("a", "b"),
      "session-memory-profile.test.sh":
        'cd "$(dirname "$0")"; touch timed.active; test ! -e a.active && test ! -e b.active && rm timed.active',
      "z.test.sh": peer("b", "a"),
    });

    const result = run(root, true);

    expect(result.status, result.stdout + result.stderr).toBe(0);
    const paths = (name: string) =>
      readFileSync(join(root, "hooks", "checks", `${name}.paths`), "utf8")
        .trim()
        .split("\n");
    expect(new Set([...paths("a"), ...paths("b")]).size).toBe(6);
    expect(result.stdout).toContain("✓ hooks/checks/session-memory-profile.test.sh");

    const failed = run(repoWith({ "bad.test.sh": "exit 1\n" }), true);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("bad.test.sh failed or did not finish");
    expect(failed.stdout).not.toContain("all passed");
  });
});
