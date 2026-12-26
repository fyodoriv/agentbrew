import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

function launch(tool: string, limit?: string) {
  const bin = mkdtempSync(join(tmpdir(), "worker-"));
  try {
    writeFileSync(join(bin, tool), '#!/bin/sh\nprintf "%s\\n" "$BASH_MAX_OUTPUT_LENGTH" "$@"\nexit 7\n', {
      mode: 0o755,
    });
    return spawnSync("/bin/sh", ["revamp/bin/limited-worker", tool, "two words", "*"], {
      env: { PATH: bin, BASH_MAX_OUTPUT_LENGTH: limit },
      encoding: "utf8",
    });
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

test("caps Claude shell output and keeps a tighter inherited limit", () => {
  const result = launch("claude");
  expect(result.status).toBe(7);
  expect(result.stdout).toBe("12000\ntwo words\n*\n");
  expect(launch("claude", "500").stdout).toBe("500\ntwo words\n*\n");
});

test("limits Codex history in this invocation and preserves arguments", () => {
  const result = launch("codex");
  expect(result.status).toBe(7);
  expect(result.stdout).toBe("\n-c\ntool_output_token_limit=3000\ntwo words\n*\n");
  expect(launch("other").status).toBe(64);
});
