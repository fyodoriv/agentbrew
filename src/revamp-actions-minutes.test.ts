// The Actions minutes part of the daily report (#2531). A fake `gh` answers
// from a JSON file, so no test reads GitHub.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = join(__dirname, "..", "revamp", "actions-minutes.mjs");
const fixture = join(__dirname, "..", "revamp", "data", "actions-minutes-2026-12.json");

const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs");
const data = JSON.parse(fs.readFileSync(process.env.FAKE_GH_DATA, "utf-8"));
const args = process.argv.slice(3);
const path = args.find((a, i) => !a.startsWith("-") && !["-X", "-f", "--input"].includes(args[i - 1]));
fs.appendFileSync(process.env.FAKE_GH_LOG, path + "\\n");
const out = (v) => process.stdout.write(JSON.stringify(v));
const jobs = path.match(/^repos\\/(.+)\\/actions\\/runs\\/(\\d+)\\/jobs$/);
const timing = path.match(/runs\\/(\\d+)\\/timing$/);
const runs = path.match(/^repos\\/(.+)\\/actions\\/runs$/);
if (path === "user/repos") out(data.repos);
else if (path === "graphql") {
  const ids = JSON.parse(fs.readFileSync(0, "utf-8")).variables.ids;
  out({ data: { nodes: ids.map((id) => ({ id, checkRuns: { pageInfo: { hasNextPage: false }, nodes: data.suites[id] } })) } });
} else if (jobs && data.broken === Number(jobs[2])) {
  process.stderr.write("gh: Server Error (HTTP 502)\\n");
  process.exit(1);
} else if (jobs) out({ jobs: data.jobs[jobs[2]] });
else if (timing) out({ run_duration_ms: 90000 });
else if (runs && data.runs[runs[1]]) out({ total_count: data.runs[runs[1]].length, workflow_runs: data.runs[runs[1]] });
else {
  process.stderr.write("gh: Not Found (HTTP 404) " + path + "\\n");
  process.exit(1);
}
`;

const NOW = "2026-12-22T12:00:00Z";
const at = (time: string) => `2026-12-22T${time}Z`;
const job = (name: string, from: string, to: string, labels = ["ubuntu-latest"], extra = {}) => ({
  name,
  labels,
  runner_group_name: "GitHub Actions",
  runner_id: 7,
  conclusion: "success",
  started_at: at(from),
  completed_at: at(to),
  ...extra,
});
const workflowRun = (id: number, name: string, status = "completed") => ({
  id,
  name,
  status,
  conclusion: status === "completed" ? "success" : null,
  run_attempt: 1,
  run_started_at: at("01:00:00"),
  check_suite_node_id: `CS_${id}`,
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "actions-minutes-"));
  writeFileSync(join(dir, "gh"), FAKE_GH);
  chmodSync(join(dir, "gh"), 0o755);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function minutes(data: object, args: string[] = []) {
  writeFileSync(join(dir, "data.json"), JSON.stringify(data));
  writeFileSync(join(dir, "calls.log"), "");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${dir}${delimiter}${process.env.PATH}`,
    FAKE_GH_DATA: join(dir, "data.json"),
    FAKE_GH_LOG: join(dir, "calls.log"),
  };
  delete env.BASH_ENV;
  delete env.ENV;
  const result = spawnSync(process.execPath, [script, "--now", NOW, "--store", join(dir, "store.json"), ...args], {
    env,
    encoding: "utf-8",
  });
  return { ...result, calls: readFileSync(join(dir, "calls.log"), "utf-8").split("\n").filter(Boolean) };
}

const privateData = {
  repos: [{ full_name: "fixture/secret", private: true, archived: false }],
  runs: { "fixture/secret": [workflowRun(1, "Release"), workflowRun(2, "Tests", "in_progress")] },
  jobs: {
    1: [
      job("linux", "01:00:00", "01:00:30"), // 30 s rounds up to 1
      job("mac", "01:00:00", "01:02:01", ["macos-15"]), // 3 minutes, ten times
      job("win", "01:00:00", "01:05:00", ["windows-latest"]), // 5 minutes, twice
      job("own", "01:00:00", "03:00:00", ["self-hosted"]), // free
      job("skip", "01:00:00", "02:00:00", ["ubuntu-latest"], { conclusion: "skipped" }),
      job("never-ran", "01:00:00", "02:00:00", ["ubuntu-latest"], { runner_id: 0, conclusion: "cancelled" }),
      job("linux", "01:00:00", "01:00:30"), // the same job, listed again by a re-run
    ],
    2: [job("test", "02:00:00", "02:04:00")],
  },
};

describe("revamp/actions-minutes.mjs", () => {
  it("counts billed minutes and reads a finished run once", () => {
    const first = minutes(privateData);
    expect(first.stderr).toBe("");
    expect(first.stdout).toContain("45 billed minutes of 2,000 free");
    expect(first.status).toBe(0);

    const second = minutes(privateData);
    expect(second.stdout).toContain("45 billed minutes");
    expect(second.calls.filter((c) => c.endsWith("/jobs"))).toEqual(["repos/fixture/secret/actions/runs/2/jobs"]);
  });

  it.each([false, true])("keeps archived private minutes with a warm cache of %s", (warm) => {
    const data = {
      repos: [
        { full_name: "fixture/secret", private: true, archived: false },
        { full_name: "fixture/open", private: false, archived: true },
      ],
      runs: { "fixture/secret": [workflowRun(1, "Tests")] },
      jobs: { 1: [job("linux", "01:00:00", "02:30:00")] },
    };
    if (warm) expect(minutes(data).status).toBe(0);
    data.repos[0].archived = true;
    const result = minutes(data, ["--free", "100", "--now", "2026-12-31T23:59:00Z"]);
    expect(result.stdout).toContain("90 billed minutes of 100 free");
    expect(result.stdout).toContain("WARNING: private repos are forecast to use 90 of 100 free minutes (limit 80%)");
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).not.toContain("fixture/secret");
    expect(result.calls.some((path) => path.includes("fixture/open"))).toBe(false);
    expect(result.calls.some((path) => path.endsWith("/jobs"))).toBe(!warm);
  });

  it("counts a run whose job list is a server error by its duration, once", () => {
    const first = minutes({ ...privateData, broken: 1 });
    expect(first.stdout).toContain("at least 6 billed minutes");

    const second = minutes(privateData);
    expect(second.calls).toContain("repos/fixture/secret/actions/runs/1/jobs");
    expect(second.stdout).toContain(": 45 billed minutes");
    expect(second.stdout).not.toContain("at least");
  });

  it("prints a private repo name only with --names", () => {
    const hidden = minutes(privateData, ["--free", "10"]);
    expect(hidden.stdout).toContain('Most: private repo 1 "Release"');
    const failed = minutes({ repos: privateData.repos, runs: {}, jobs: {} });
    expect(failed.status).toBe(2);
    for (const result of [hidden, failed]) expect(result.stdout + result.stderr).not.toContain("secret");
    expect(minutes(privateData, ["--names"]).stdout).toContain("fixture/secret: ");
  });

  it("counts a job from the first second of the month, not before", () => {
    const span = (from: string, to: string) =>
      job("edge", "00:00:00", "00:00:00", undefined, { started_at: from, completed_at: to });
    const result = minutes({
      ...privateData,
      runs: { "fixture/secret": [workflowRun(1, "Release")] },
      jobs: {
        1: [span("2026-11-30T23:59:00Z", "2026-12-01T00:04:00Z"), span("2026-12-01T00:00:00Z", "2026-12-01T00:02:00Z")],
      },
    });
    expect(result.stdout).toContain(": 2 billed minutes");
  });

  it("never prints a number when GitHub cannot be read", () => {
    const result = minutes({ repos: privateData.repos, runs: {}, jobs: {} });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("HTTP 404");
  });

  it("warns when one public repo holds over half of the job slots for a day", () => {
    const check = (name: string, hours: number) => ({
      name,
      conclusion: "SUCCESS",
      startedAt: "2026-12-21T12:00:00Z",
      completedAt: new Date(Date.parse("2026-12-21T12:00:00Z") + hours * 3_600_000).toISOString(),
    });
    const result = minutes({
      repos: [{ full_name: "fixture/open", private: false, archived: false }],
      runs: { "fixture/open": [workflowRun(3, "CI")] },
      suites: { CS_3: [...Array.from({ length: 12 }, () => check("matrix", 23)), check("lint", 1)] },
    });
    expect(result.stdout).toContain("WARNING: fixture/open used 16,620 job minutes (last 24 h)");
    expect(result.stdout).toContain('Most: job "CI / matrix", 16,560 minutes');
    expect(result.status).toBe(1);
    expect(result.calls).not.toContain("repos/fixture/open/actions/runs/3/jobs");
  });

  it("warns within 24 hours of the workflow change on the recorded December data", () => {
    const result = spawnSync(process.execPath, [script, "--replay", fixture], { encoding: "utf-8" });
    expect(result.stdout).toContain("First warning: 2026-12-20T08:00:00Z");
    expect(result.stdout).toContain('Most: private repo 1 "Nightly build"');
    expect(result.status).toBe(1);
  });

  it("refuses an unknown argument", () => {
    expect(spawnSync(process.execPath, [script, "--fre", "1"]).status).toBe(64);
  });
});
