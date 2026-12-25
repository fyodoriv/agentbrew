import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentfileMergeKeys } from "./agentfile.js";

const run = promisify(execFile);
const repo = join(import.meta.dirname, "..");
const loader = pathToFileURL(join(repo, "node_modules/tsx/dist/loader.mjs")).href;
const { version } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
// A real spawn transpiles the whole import graph with tsx, which is slow under load.
const CLI_SPAWN_TIMEOUT_MS = 60_000;
const CLI_TEST_TIMEOUT_MS = CLI_SPAWN_TIMEOUT_MS + 5_000;
let home: string;

// A home with a state file, so the CLI has a status banner to print.
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agentbrew-merge-keys-cli-"));
  const config = join(home, ".config/agentbrew");
  mkdirSync(config, { recursive: true });
  mkdirSync(join(home, "bin"));
  writeFileSync(join(config, "state.yaml"), "schemaVersion: 1\nagents: []\ncatalogVersion: '0.1.0'\n");
  writeFileSync(
    join(config, "upgrade-check.json"),
    JSON.stringify({ checkedAt: new Date().toISOString(), latestVersion: version }),
  );
  writeFileSync(join(home, "bin/npm"), "#!/bin/sh\nprintf '/fixture-not-global\\n'\n", { mode: 0o700 });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("real agentfile merge-keys CLI", () => {
  it("prints only the keys on stdout and keeps the banner on stderr", { timeout: CLI_TEST_TIMEOUT_MS }, async () => {
    const result = await run(
      process.execPath,
      ["--import", loader, join(repo, "src/cli.ts"), "agentfile", "merge-keys"],
      {
        cwd: home,
        env: {
          HOME: home,
          USERPROFILE: home,
          PATH: `${join(home, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`,
          AGENTBREW_NO_AUTO_INIT: "1",
          AGENTBREW_EVENTS: "0",
          NO_COLOR: "1",
        },
        timeout: CLI_SPAWN_TIMEOUT_MS,
      },
    );

    expect(result.stdout).toBe(
      agentfileMergeKeys()
        .map((key) => `${key}\n`)
        .join(""),
    );
    expect(result.stderr).toContain("⚡");
  });
});
