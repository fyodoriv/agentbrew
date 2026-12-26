import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

function launch(tool: string, version = "2.1.261") {
  const bin = mkdtempSync(join(tmpdir(), "worker-"));
  try {
    writeFileSync(
      join(bin, tool),
      `#!/bin/sh
if [ "$1" = --version ]; then echo "$VERSION (Claude Code)"; exit; fi
printf '%s\\0' "$@"
exit 7
`,
      { mode: 0o755 },
    );
    const result = spawnSync("/bin/sh", ["revamp/bin/limited-worker", tool, "two words", "*", "Inspect the build"], {
      env: { PATH: bin, VERSION: version },
      encoding: "utf8",
    });
    return { status: result.status, args: result.stdout.split("\0").slice(0, -1) };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

test("passes the inline ceiling only to supported Claude sessions", () => {
  expect(launch("claude").args.slice(0, 2)).toEqual(["--settings", '{"bashOutputMaxChars":12000}']);
  expect(launch("claude", "2.1.260").status).toBe(64);
  expect(launch("claude", "unknown").status).toBe(64);
  expect(launch("other").status).toBe(64);
});

test.each(["codex", "claude"])("%s keeps arguments and supplies recovery instructions", (tool) => {
  const { status, args } = launch(tool);
  expect(status).toBe(7);
  if (tool === "codex") expect(args.slice(0, 2)).toEqual(["-c", "tool_output_token_limit=3000"]);
  expect(args.slice(2, 4)).toEqual(["two words", "*"]);
  expect(args).toHaveLength(5);
  expect(args[4]).toContain("Inspect the build");
  expect(args[4]).toContain("private file");
  expect(args[4]).toContain("omitted range");
  expect(args[4]).toContain("saved path");
});
