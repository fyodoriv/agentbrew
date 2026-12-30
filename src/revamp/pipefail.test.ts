import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

// Load only the function under test. Never run the live script entry points.
function probe(script: string, name: string, body: string) {
  const root = mkdtempSync(join(tmpdir(), "revamp-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const source = readFileSync(`revamp/${script}.sh`, "utf8");
  const fn = source.match(new RegExp(`^${name}\\(\\) \\{[^]*?^\\}`, "m"))?.[0];
  if (!fn) throw new Error(`Missing ${name}`);
  const result = spawnSync("bash", ["-uo", "pipefail", "-c", `${fn}\n${body}`], {
    cwd: root,
    encoding: "utf8",
    env: { HOME: root, HOME_DIR: root, TMPDIR: root, PATH: "/usr/bin:/bin" },
  });
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("");
  return { status: result.status, root };
}

// Fill more than a pipe buffer with lines that survive the first filter.
it.each([
  ["ignored", "cp: file: No such file or directory", 0],
  ["mixed", "cp: file: Permission denied", 2],
] as const)("handles a long stream of %s copy errors", (_, line, expected) => {
  const { status, root } = probe(
    "restore-rehearsal",
    "clone_target",
    `
    cp() {
      echo 'cp: sock is a socket (not copied)' >&2
      awk 'BEGIN { for (i=0; i<65536; i++) print "${line}" }' >&2
      return 1
    }
    clone_target sample frozen errors
    `,
  );
  expect(readFileSync(join(root, "errors"), "utf8")).toBe(
    "cp: sock is a socket (not copied)\n" + (line + "\n").repeat(65536),
  );
  expect(status).toBe(expected);
});

it("keeps a connected memory row in a long listing", () => {
  const result = probe(
    "agent-check",
    "mcp_memory_on",
    `
    run_cmd() { awk 'BEGIN { for (i=0; i<65536; i++) print "memory: connected" }'; }
    mcp_memory_on example
    `,
  );
  expect(result.status).toBe(0);
});

it("checks a long synthetic dashboard key stream without printing it", () => {
  const result = probe(
    "posthog-dashboard",
    "key_ok",
    `
    key_stream() { awk 'BEGIN { printf "phx_%024d\\n", 0; for (i=0; i<65536; i++) print "padding" }'; }
    key_ok
    `,
  );
  expect(result.status).toBe(0);
});
