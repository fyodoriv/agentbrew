import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Issue #2694: the daily report's Dashboards block and its receipt copy.
const REVAMP = join(import.meta.dirname, "..", "..", "revamp");
const URL = "https://claude.ai/artifact/AbCdEf123";
const GAPS = "G12\topen\t4\t<= 0\nG14\topen\t3\t<= 0\nopen_gaps 12\n";
const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const finding = (ordinal: number) => ({
  session_id: "private-session-id",
  rule_name: "fixture-rule",
  agent: "claude",
  message_ordinal: ordinal,
  redacted_match: "PRIVATE chat text",
  project: "/private/path",
});

// The real report scripts beside stub siblings, and stub tools first on PATH.
function setup(fixture: { due?: number; viewers?: number; gaps?: string; findings?: object[]; cursor?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "revamp-dashboards-"));
  roots.push(root);
  const bin = join(root, "bin");
  const revamp = join(root, "revamp");
  mkdirSync(bin);
  mkdirSync(revamp);
  for (const file of ["read-report.py", "record-report.py", "report-url.bash", "schedule-policy.bash"])
    copyFileSync(join(REVAMP, file), join(revamp, file));
  // report-url.bash reads the link through S20's settings parser.
  mkdirSync(join(revamp, "tests"));
  copyFileSync(join(REVAMP, "tests", "helpers.bash"), join(revamp, "tests", "helpers.bash"));
  const calls = join(root, "calls");
  const stub = (path: string, body: string) => {
    writeFileSync(path, `#!/bin/bash\n${body}\n`);
    chmodSync(path, 0o755);
  };
  const set = (next: typeof fixture) => {
    const all = { due: 0, viewers: 0, gaps: GAPS, findings: [finding(1)], cursor: 0, ...next };
    stub(join(revamp, "metrics.sh"), `[ "$1" = due ] && exit ${all.due}; echo metrics >>"${calls}"`);
    stub(join(revamp, "run.sh"), `echo run >>"${calls}"; echo "/private/path reason"`);
    stub(join(revamp, "usage-gaps.sh"), `printf '%s' '${all.gaps}'`);
    stub(join(bin, "heavy-run"), 'exec "$@"');
    stub(join(bin, "dotfiles-mac-dashboard"), `echo "down: /private/path" >&2; exit ${all.viewers}`);
    const listing = JSON.stringify({ findings: all.findings, next_cursor: all.cursor });
    stub(join(bin, "agentsview"), `printf '%s' '${listing}'`);
  };
  set(fixture);
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    REVAMP_DAILY_REPORT: join(root, "daily.json"),
    REVAMP_REPORT_VERSIONS: join(root, "versions.jsonl"),
    REVAMP_DAILY_REPORT_URL: URL,
  };
  const run = (script: string, args: string[] = [], input = "") =>
    spawnSync("python3", ["-I", join(revamp, script), ...args], { env, input, encoding: "utf8" });
  const block = () => {
    const result = run("read-report.py", ["--dashboards"]);
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  const save = (text: string) =>
    run("read-report.py", ["--saved", URL, "v1"], `Pivots\nNone\nMerged PRs\nNone\n${text}Upkeep\nprose`);
  return { root, set, run, block, save, calls };
}

const rows = (block: string) => block.trim().split("\n").slice(2);

describe("daily report dashboards block", () => {
  it("prints numbers and finding sources only and copies them from the saved page into the receipt", () => {
    const t = setup();
    const block = t.block();
    expect(rows(block)).toEqual([
      "Viewers answer: yes",
      "Open usage gaps: 12",
      "New secret findings: 1 (fixture-rule from claude 1)",
      "Finished chats open over 24 h: 3",
    ]);
    expect(block).not.toMatch(/private/i);
    expect(t.save(block).status).toBe(0);
    const record = t.run("record-report.py", [], '{"pivots_first": true, "prs": []}');
    expect(record.status, record.stderr).toBe(0);
    const receipt = JSON.parse(readFileSync(join(t.root, "daily.json"), "utf8"));
    expect(receipt.dashboards).toEqual({
      read_at: block.split("\n")[1].slice("Read ".length),
      viewers_answer: 1,
      open_gaps: 12,
      new_secret_findings: 1,
      new_secret_sources: "fixture-rule from claude 1",
      stale_finished_chats: 3,
    });
    expect(readFileSync(join(t.root, "secret-findings-seen.json"), "utf8")).not.toMatch(/private/i);
  });

  it("says unknown, never 0, for what it cannot read", () => {
    const t = setup({ viewers: 7, gaps: "" });
    expect(rows(t.block()).map((line) => line.split(": ")[1])).toEqual(["unknown", "unknown", "unknown", "unknown"]);
  });

  it("says no for a silent viewer and unknown for a findings list that is cut off", () => {
    const t = setup({ viewers: 1, cursor: 500 });
    expect(rows(t.block())).toEqual(
      expect.arrayContaining(["Viewers answer: no", "Open usage gaps: unknown", "New secret findings: unknown"]),
    );
  });

  it("says unknown for the gap total when the session archive cannot be read", () => {
    const t = setup({ gaps: "G12\topen\t-\t<= 0\nG14\topen\t3\t<= 0\nopen_gaps 12\n" });
    expect(rows(t.block())).toEqual(expect.arrayContaining(["Viewers answer: yes", "Open usage gaps: unknown"]));
  });

  it("counts a finding as new for one day after a report first counts it", () => {
    const t = setup();
    t.block();
    const file = join(t.root, "secret-findings-seen.json");
    const seen = JSON.parse(readFileSync(file, "utf8"));
    for (const key of Object.keys(seen)) seen[key] = "2026-01-01T00:00:00Z";
    writeFileSync(file, JSON.stringify(seen));
    t.set({ findings: [finding(1), finding(2)] });
    expect(rows(t.block())).toContain("New secret findings: 1 (fixture-rule from claude 1)");
  });

  // Issue #2688: the owner learns which rule and agent, never the value.
  it("names each new finding's rule and agent, and nothing that is not a name", () => {
    const t = setup({
      findings: [
        { ...finding(1), rule_name: "github-pat", agent: "codex" },
        { ...finding(2), rule_name: "github-pat", agent: "codex" },
        { ...finding(3), rule_name: "PRIVATE value", agent: "/private/path" },
      ],
    });
    const block = t.block();
    expect(rows(block)).toContain("New secret findings: 3 (github-pat from codex 2, other from other 1)");
    expect(block).not.toMatch(/private/i);
    expect(t.save(block).status).toBe(0);
  });

  it("sends the plan's numbers only when the last send is overdue", () => {
    const t = setup();
    t.block();
    expect(existsSync(t.calls)).toBe(false);
    t.set({ due: 1 });
    const block = t.block();
    expect(readFileSync(t.calls, "utf8")).toBe("run\nmetrics\n");
    expect(block).not.toContain("reason");
  });

  it.each([
    ["an added line", (block: string) => `${block}chat /private/path\n`],
    ["text in place of a number", (block: string) => block.replace("gaps: 12", "gaps: abc123")],
    ["text in place of a source", (block: string) => block.replace(/\(fixture-rule.*\)/, "(see /private/path)")],
    ["a source on another row", (block: string) => block.replace("gaps: 12", "gaps: 12 (a from b 1)")],
    ["an old read time", (block: string) => block.replace(/Read .*/, "Read 2026-01-01T00:00:00Z")],
    ["no block", () => ""],
  ])("refuses a saved page with %s", (_name, change) => {
    const t = setup();
    expect(t.save(change(t.block())).status).toBe(1);
    expect(existsSync(join(t.root, "versions.jsonl"))).toBe(false);
  });
});
