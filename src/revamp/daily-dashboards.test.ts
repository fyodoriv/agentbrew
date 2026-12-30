import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

function runnerFixture() {
  const t = setup({ due: 1 });
  const revamp = join(t.root, "revamp");
  const runner = join(revamp, "run.sh");
  const out = join(revamp, "last-run.tsv");
  const receipt = `${out}.receipt`;
  copyFileSync(join(REVAMP, "run.sh"), runner);
  const ids = Array.from({ length: 29 }, (_, i) => `S${String(i + 1).padStart(2, "0")}`);
  writeFileSync(join(revamp, "STORIES.md"), ids.map((id) => `| ${id} | check |`).join("\n"));
  const old = `story\tstatus\treason\n${ids.map((id) => `${id}\tgreen\t\n`).join("")}`;
  writeFileSync(out, old);
  writeFileSync(receipt, "previous receipt\n");
  const tap = ids.map((id, i) => `${i === 28 ? "not " : ""}ok ${i + 1} ${id} check`);
  writeFileSync(join(t.root, "bin", "bats"), `#!/bin/sh\necho '1..29\n${tap.join("\n")}'\nexit 1\n`, { mode: 0o755 });
  const direct = () => spawnSync("bash", [runner], { env: t.env, encoding: "utf8" });
  return { ...t, direct, out, old, receipt };
}

describe("revamp runner saves", () => {
  it.each(["direct", "overdue"])("retains the previous run on failed replacement (%s)", (mode) => {
    const t = runnerFixture();
    writeFileSync(
      join(t.root, "bin", "mv"),
      '#!/bin/sh\ncase "$2" in */last-run.tsv) exit 1;; esac\nexec /bin/mv "$@"\n',
      { mode: 0o755 },
    );
    if (mode === "direct") {
      const result = t.direct();
      expect(result.status).toBeGreaterThan(0);
      expect(result.stderr).toContain("Cannot save results. Previous run retained.");
      expect(result.stdout).not.toContain("green 29");
    } else {
      const result = t.run("read-report.py", ["--dashboards"]);
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("the numbers were not sent: run.sh exit");
      expect(existsSync(t.calls)).toBe(false);
    }
    expect(readFileSync(t.out, "utf8")).toBe(t.old);
    expect(readFileSync(t.receipt, "utf8")).toBe("previous receipt\n");
  });

  it("does not announce a saved run when the receipt cannot be written", () => {
    const t = runnerFixture();
    rmSync(t.receipt);
    mkdirSync(t.receipt);
    const result = t.direct();
    expect(result.status).toBeGreaterThan(0);
    expect(result.stdout).not.toContain("receipt");
  });

  it("accepts complete saved results with a red check", () => {
    const t = runnerFixture();
    const result = t.direct();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("green 28 of 29 (red 1, incomplete 0)");
    expect(readFileSync(t.receipt, "utf8")).toContain("red=1");
  });
});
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
  rule_name: "github-pat",
  agent: "claude",
  message_ordinal: ordinal,
  redacted_match: "PRIVATE chat text",
  project: "/private/path",
});

// The real report scripts beside stub siblings, and stub tools first on PATH.
function setup(
  fixture: {
    tokens?: number | null;
    due?: number;
    canSend?: number;
    viewers?: number;
    gaps?: string;
    findings?: object[];
    pending?: string;
    inline?: boolean;
    mismatch?: boolean;
    revision?: number;
  } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "revamp-dashboards-")));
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
  const set = (next: typeof fixture, archive = join(root, ".agentsview")) => {
    const all = { due: 0, canSend: 0, viewers: 0, gaps: GAPS, findings: [finding(1)], ...next };
    stub(
      join(revamp, "metrics.sh"),
      `[ "$1" = due ] && exit ${all.due}; [ "$1" = can-send ] && { echo "not sent: fixture reason"; exit ${all.canSend}; }; echo metrics >>"${calls}"`,
    );
    mkdirSync(join(revamp, "bin"), { recursive: true });
    stub(join(revamp, "bin", "owner-time"), `echo "owner-time $1" >>"${calls}"`);
    stub(join(revamp, "run.sh"), `echo run >>"${calls}"; echo "/private/path reason"`);
    stub(
      join(revamp, "usage-gaps.sh"),
      `[ "$AGENT_VIEWER_DATA_DIR" = "${archive}" ] && [ "$AGENTSVIEW_DATA_DIR" = "${archive}" ] || exit 1
printf '%s' '${all.gaps}'`,
    );
    stub(join(bin, "heavy-run"), 'exec "$@"');
    stub(join(bin, "dotfiles-mac-dashboard"), `echo "down: /private/path" >&2; exit ${all.viewers}`);
    writeFileSync(
      join(revamp, "token-usage.mjs"),
      `console.log(JSON.stringify([{tokensPerPR:${all.tokens ?? null},warnings:[]}]))`,
    );
    mkdirSync(archive, { recursive: true });
    execFileSync(
      "python3",
      [
        "-I",
        "-c",
        `
import json, sqlite3, sys
data = json.load(sys.stdin)
full = "bd4c273e0d48a52d630b8c3c270b5444891b447cd47d31ae979935e5c0810a93"
inline = "e4715ff25317b20625ffe3e81eac4181eb48ac9361eb007753966863e900bb14"
stamp = inline if data.get("inline") else full
finding_stamp = (full if stamp == inline else inline) if data.get("mismatch") else stamp
with sqlite3.connect(sys.argv[1]) as db:
    db.executescript("""
        DROP TABLE IF EXISTS sessions;
        DROP TABLE IF EXISTS secret_findings;
        CREATE TABLE sessions(id, started_at, created_at, deleted_at, message_count, secrets_rules_version, agent,
                              transcript_revision integer default 1);
        CREATE TABLE secret_findings(session_id, rule_name, location_kind, message_ordinal, call_index,
                                     event_index, match_index, confidence, rules_version, redacted_match);
        INSERT INTO sessions VALUES ('old', '2000-01-01', NULL, NULL, 1, '', 'old', 1);
    """)
    db.execute("INSERT INTO sessions VALUES ('base', date('now'), NULL, NULL, 1, ?, 'base', 1)", (stamp,))
    if "pending" in data:
        db.execute("INSERT INTO sessions VALUES ('waiting', '', date('now'), NULL, 1, ?, 'test', 1)", (data["pending"],))
    for item in data["findings"]:
        key = item["session_id"] + str(item["message_ordinal"])
        db.execute("INSERT INTO sessions VALUES (?, date('now'), NULL, NULL, 1, ?, ?, ?)",
                   (key, stamp, item["agent"], data.get("revision", 1)))
        db.execute("INSERT INTO secret_findings VALUES (?, ?, 'message', ?, NULL, NULL, 0, 'definite', ?, ?)",
                   (key, item["rule_name"], item["message_ordinal"], finding_stamp, item["redacted_match"]))
`,
        join(archive, "sessions.db"),
      ],
      { input: JSON.stringify(all) },
    );
    const findings = all.findings.map((item) => {
      const row = item as ReturnType<typeof finding>;
      return {
        ...row,
        session_id: row.session_id + row.message_ordinal,
        rule_name: row.rule_name,
        location_kind: "message",
        match_index: 0,
        confidence: "definite",
      };
    });
    stub(join(bin, "agentsview"), `printf '%s' '${JSON.stringify({ findings })}'`);
  };
  set(fixture);
  const env = {
    AGENT_VIEWER_DATA_DIR: "",
    AGENTSVIEW_DATA_DIR: "",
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
  // An earlier report that saw no finding, so the next one can count new ones.
  const seed = () => writeFileSync(join(root, "secret-findings-seen.json"), "{}");
  return { root, set, seed, run, block, save, calls, env };
}

const rows = (block: string) => block.trim().split("\n").slice(2);

describe("daily report dashboards block", () => {
  it("warns about open findings outside the publishable block", () => {
    const t = setup();
    const result = t.run("read-report.py", ["--dashboards"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("4 possible secrets in chat history");
    expect(result.stderr).toContain("Replace the credential, then mark it as seen");
    expect(result.stdout).not.toContain("possible secrets");
    expect(result.stdout + result.stderr).not.toMatch(/PRIVATE chat text|private-session-id|\/private\/path/);
  });

  it("keeps seen findings open and suppresses only the reviewed false match and revision", () => {
    const t = setup();
    const day = new Date().toISOString().slice(0, 10);
    const command = (...args: string[]) => t.run("read-report.py", args);
    expect(command("--secret-gap").stdout.trim()).toBe("1 2");
    const listed = command("--secret-review");
    expect(listed.stdout).toContain("1 possible secret in chat history");
    expect(listed.stdout + listed.stderr).not.toMatch(/PRIVATE chat text|private-session-id|\/private\/path/);
    const id = listed.stdout.match(/^Group ID ([0-9a-f]{64})$/m)?.[1] ?? "";
    expect(id).toHaveLength(64);
    const review = ["github-pat", "claude", day, id];
    expect(command("--secret-mark", "false", ...review.slice(0, -1), "0".repeat(64)).status).toBe(1);
    expect(command("--secret-mark", "seen", ...review).status).toBe(0);
    expect(command("--secret-gap").stdout.trim()).toBe("1 2");
    expect(command("--secret-mark", "false", ...review).status).toBe(0);
    expect(command("--secret-gap").stdout.trim()).toBe("0 2");
    const ledger = readFileSync(join(t.root, "secret-triage.json"), "utf8");
    expect(ledger).not.toMatch(/PRIVATE|private-session-id|\/private\/path/i);
    t.seed();
    expect(rows(t.block())).toContain("New secret findings: 0");
    t.set({ revision: 2 });
    expect(command("--secret-gap").stdout.trim()).toBe("1 2");
  });

  it("refuses to mark a changed transcript even when the group count stays the same", () => {
    const t = setup();
    const day = new Date().toISOString().slice(0, 10);
    const command = (...args: string[]) => t.run("read-report.py", args);
    // The reviewed baseline accepts a count when it provides no group ID.
    const reviewed = command("--secret-review").stdout.match(/^Group ID ([0-9a-f]{64})$/m)?.[1] ?? "1";
    t.set({ revision: 2 });
    expect(command("--secret-gap").stdout.trim()).toBe("1 2");
    const marked = command("--secret-mark", "false", "github-pat", "claude", day, reviewed);
    expect(marked.status).toBe(1);
    expect(reviewed).toHaveLength(64);
    expect(marked.stderr).toContain("Finding group changed");
    expect(command("--secret-gap").stdout.trim()).toBe("1 2");
    expect(existsSync(join(t.root, "secret-triage.json"))).toBe(false);
  });

  it("explains why an unrecognized rule or agent stays open", () => {
    const t = setup({ findings: [{ ...finding(1), rule_name: "unlisted-rule", agent: "unlisted-agent" }] });
    const listed = t.run("read-report.py", ["--secret-review"]);
    expect(listed.stdout).toContain("other from other");
    expect(listed.stdout).toContain("Groups labeled other cannot be marked");
    expect(listed.stdout).not.toMatch(/Group ID|unlisted-rule|unlisted-agent/);
  });

  it.each(["Project counts unavailable.", "Project not known for more than 10% of tokens."])(
    "keeps the fixed S29 explanation on the saved line: %s",
    (planReason) => {
      const t = setup();
      const script = join(t.root, "revamp", "token-usage.mjs");
      const weekly = { tokensPerPR: 56, planTokensPerPR: null, planReason, warnings: [] };
      writeFileSync(script, `console.log(JSON.stringify([${JSON.stringify(weekly)}]))`);
      const block = t.block();
      expect(block).toContain(planReason);
      expect(t.save(block).status).toBe(0);
      expect(t.save(block.replace(planReason, "hidden")).status).not.toBe(0);
      writeFileSync(script, `console.log(JSON.stringify([${JSON.stringify({ ...weekly, planReason: "hidden" })}]))`);
      expect(t.block()).not.toContain("hidden");
    },
  );

  it("keeps both S29 counts on the saved line and refuses extra text", () => {
    const t = setup();
    writeFileSync(
      join(t.root, "revamp", "token-usage.mjs"),
      "console.log(JSON.stringify([{tokensPerPR:56,planTokensPerPR:39.5,otherShare:0.2,notKnownTokens:10,warnings:[]}]))",
    );
    const block = t.block();
    expect(block).toContain("Tokens per merged PR (7 days): 56 (plan 40, other 20.0%, not known 10)");
    expect(t.save(block.replace("plan 40", "plan hidden")).status).not.toBe(0);
    expect(t.save(block).status).toBe(0);
  });

  it("prints numbers and rule names only and copies them from the saved page into the receipt", () => {
    const t = setup({ tokens: 12345678.5 });
    t.seed();
    const block = t.block();
    expect(rows(block)).toEqual([
      "Viewers answer: yes",
      "Open usage gaps: 12",
      "New secret findings: 1 (github-pat 1)",
      "Resident workers done for over 24 h: 3",
      "Tokens per merged PR (7 days): 12345679",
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
      new_secret_sources: "github-pat 1",
      stale_finished_chats: 3,
      tokens_per_merged_pr: 12345679,
    });
    expect(readFileSync(join(t.root, "secret-findings-seen.json"), "utf8")).not.toMatch(/private/i);
  });

  it("says unknown, never 0, for what it cannot read", () => {
    const t = setup({ viewers: 7, gaps: "" });
    expect(rows(t.block()).map((line) => line.split(": ")[1])).toEqual(Array(5).fill("unknown"));
  });

  it("says no for a silent viewer and unknown for an incomplete scan", () => {
    const t = setup({ viewers: 1, pending: "" });
    expect(rows(t.block())).toEqual(
      expect.arrayContaining(["Viewers answer: no", "Open usage gaps: unknown", "New secret findings: unknown"]),
    );
  });

  it.each(["", "stale"])("leaves first-seen data alone with a pending scan (%s)", (pending) => {
    const t = setup({ findings: [], pending });
    const file = join(t.root, "secret-findings-seen.json");
    expect(rows(t.block())).toContain("New secret findings: unknown");
    expect(existsSync(file)).toBe(false);
    t.seed();
    t.set({ pending });
    expect(rows(t.block())).toContain("New secret findings: unknown");
    expect(readFileSync(file, "utf8")).toBe("{}");
  });

  it.each(["current", "legacy", "both"])("shares the selected archive with G12 (%s)", (mode) => {
    const t = setup({ findings: [] });
    t.seed();
    const selected = join(t.root, "selected archive");
    if (mode !== "current") t.env.AGENT_VIEWER_DATA_DIR = selected;
    if (mode === "current") t.env.AGENTSVIEW_DATA_DIR = selected;
    if (mode === "both") t.env.AGENTSVIEW_DATA_DIR = join(t.root, ".agentsview");
    t.set({ inline: true }, selected);
    expect(rows(t.block())).toContain("New secret findings: 1 (github-pat 1)");
  });

  it("leaves first-seen data unchanged when accepted session and finding stamps differ", () => {
    const t = setup();
    t.seed();
    t.block();
    const file = join(t.root, "secret-findings-seen.json");
    const before = readFileSync(file, "utf8");
    t.set({ findings: [finding(2)], mismatch: true });
    expect(rows(t.block())).toContain("New secret findings: unknown");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("skips a competing first-seen update and retries on the next report", () => {
    const t = setup();
    t.seed();
    writeFileSync(
      join(t.root, "revamp", "competing.py"),
      `import fcntl, os, runpy, sys
from pathlib import Path
with Path(os.environ["REVAMP_DAILY_REPORT"]).with_name("secret-findings-seen.lock").open("a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    sys.argv = ["read-report.py", "--dashboards"]
    runpy.run_path(str(Path(__file__).with_name("read-report.py")), run_name="__main__")
`,
    );
    const result = t.run("competing.py");
    expect(result.status, result.stderr).toBe(0);
    expect(rows(result.stdout)).toContain("New secret findings: unknown");
    expect(readFileSync(join(t.root, "secret-findings-seen.json"), "utf8")).toBe("{}");
    expect(rows(t.block())).toContain("New secret findings: 1 (github-pat 1)");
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
    expect(rows(t.block())).toContain("New secret findings: 1 (github-pat 1)");
  });

  // Issue #2723: a finding holds no time, so the first report cannot tell old from new.
  it("takes the first report's findings as old and says unknown, then counts later ones", () => {
    const t = setup();
    expect(rows(t.block())).toContain("New secret findings: unknown");
    expect(rows(t.block())).toContain("New secret findings: 0");
    t.set({ findings: [finding(1), finding(2)] });
    expect(rows(t.block())).toContain("New secret findings: 1 (github-pat 1)");
  });

  it("says 0 on a first report with no finding", () => {
    expect(rows(setup({ findings: [] }).block())).toContain("New secret findings: 0");
  });

  it("combines findings across agents and prints only rule names and counts", () => {
    const t = setup({
      findings: [
        { ...finding(1), rule_name: "github-pat", agent: "codex" },
        { ...finding(2), rule_name: "github-pat", agent: "second-agent" },
        { ...finding(3), rule_name: "codex", agent: "/private/path" },
      ],
    });
    t.seed();
    const block = t.block();
    expect(rows(block)).toContain("New secret findings: 3 (github-pat 2, other 1)");
    expect(block).not.toMatch(/private/i);
    expect(t.save(block).status).toBe(0);
    expect(readFileSync(join(t.root, "versions.jsonl"), "utf8")).not.toMatch(/private|second-agent|codex/i);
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

  // Issue #2723: with nothing to send to, the last-send time is never written.
  // macOS keeps about 28 days of app time, so a refused send still saves it.
  it("only saves the owner-time rows, and says why, when the numbers cannot be sent", () => {
    const t = setup({ due: 1, canSend: 1 });
    t.block();
    const result = t.run("read-report.py", ["--dashboards"]);
    expect(result.stderr).toContain("not sent: fixture reason");
    expect(readFileSync(t.calls, "utf8")).toBe("owner-time snapshot\nowner-time snapshot\n");
  });

  it.each([
    ["yes", "", 0],
    ["no", "not sent: agentbrew telemetry consent is not yes", 1],
  ])("metrics.sh can-send follows telemetry consent %s", (consent, reason, status) => {
    const root = mkdtempSync(join(tmpdir(), "revamp-consent-"));
    roots.push(root);
    writeFileSync(join(root, "state.json"), JSON.stringify({ consent }));
    writeFileSync(join(root, "key"), `phc_${"a".repeat(24)}\n`);
    const result = spawnSync("bash", [join(REVAMP, "metrics.sh"), "can-send"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: root,
        AGENTBREW_TELEMETRY_STATE: join(root, "state.json"),
        AGENTBREW_TELEMETRY_SINK_FILE: join(root, "no-sink.json"),
        REVAMP_KEY_FILE: join(root, "key"),
      },
    });
    expect(result.status, result.stderr).toBe(status);
    expect(result.stdout).toContain(reason);
  });

  it.each([
    ["an added line", (block: string) => `${block}chat /private/path\n`],
    ["text in place of a number", (block: string) => block.replace("gaps: 12", "gaps: abc123")],
    ["text in place of a source", (block: string) => block.replace(/\(github-pat.*\)/, "(see /private/path)")],
    ["an agent as a rule", (block: string) => block.replace("github-pat 1", "codex 1")],
    ["an agent label", (block: string) => block.replace("github-pat 1", "github-pat from agent 1")],
    ["a source on another row", (block: string) => block.replace("gaps: 12", "gaps: 12 (a 1)")],
    ["an old read time", (block: string) => block.replace(/Read .*/, "Read 2026-01-01T00:00:00Z")],
    ["no block", () => ""],
  ])("refuses a saved page with %s", (_name, change) => {
    const t = setup();
    t.seed();
    const block = t.block();
    const changed = change(block);
    expect(changed).not.toBe(block);
    expect(t.save(changed).status).toBe(1);
    expect(existsSync(join(t.root, "versions.jsonl"))).toBe(false);
  });
});
