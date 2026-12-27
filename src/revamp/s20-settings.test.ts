import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Issue #2067: story S20 reads its settings from a local file, and
// revamp/read-report.py checks the receipt against the saved page version.
const REVAMP = join(import.meta.dirname, "..", "..", "revamp");
const HELPERS = join(REVAMP, "tests", "helpers.bash");
const READER = join(REVAMP, "read-report.py");
const URL = "https://claude.ai/artifact/AbCdEf123";
const roots: string[] = [];
const BLOCK = [
  "Dashboards",
  `Read ${new Date().toISOString().replace(/\.\d+Z$/, "Z")}`,
  "Viewers answer: yes",
  "Open usage gaps: 12",
  "New secret findings: 0",
  "Resident workers done for over 24 h: unknown",
  "Tokens per merged PR (7 days): unknown",
].join("\n");
const PAGE = `Pivots\nNone\nMerged PRs\nNone\n${BLOCK}\nUpkeep\nExample metrics`;

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "revamp-s20-"));
  roots.push(root);
  return root;
}

// A child env with no REVAMP_* variable and no shell start-up files.
function cleanEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home };
  return { ...env, ...extra };
}

function load(home: string, extra: Record<string, string> = {}, file?: string) {
  if (file !== undefined) writeFileSync(join(home, "settings.env"), file);
  const script = `source "$1"; printf '%s|%s|%s|%s|%s\\n' "\${REVAMP_DAILY_REPORT_START-unset}" \
"\${REVAMP_DAILY_REPORT_TZ-unset}" "\${REVAMP_DAILY_REPORT_READER-unset}" "$REVAMP_SETTINGS_ERROR" \
"$(bash -c 'echo "\${REVAMP_DAILY_REPORT_START-unset}"')"`;
  return spawnSync("bash", ["-c", script, "load", HELPERS], {
    encoding: "utf8",
    env: cleanEnv(home, { REVAMP_SETTINGS: join(home, "settings.env"), ...extra }),
  });
}

describe("S20 settings file", () => {
  it("loads REVAMP_ settings from the file and exports them to child processes", () => {
    const home = scratch();
    const r = load(
      home,
      {},
      '# S20 schedule\n\nREVAMP_DAILY_REPORT_START=2026-12-14\nREVAMP_DAILY_REPORT_TZ="America/Toronto"\n' +
        "REVAMP_DAILY_REPORT_READER=~/bin/read-report\n",
    );
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe(`2026-12-14|America/Toronto|${home}/bin/read-report||2026-12-14`);
  });

  it("leaves the settings unset and reports no error when the file is missing", () => {
    const r = load(scratch());
    expect(r.stdout.trim()).toBe("unset|unset|unset||unset");
  });

  it("never runs code from the file and records the first bad line", () => {
    const home = scratch();
    const marker = join(home, "ran");
    const r = load(
      home,
      {},
      `REVAMP_DAILY_REPORT_START=2026-12-14\ntouch ${marker}\nREVAMP_DAILY_REPORT_TZ=$(touch ${marker})\nexport PATH=/x\n`,
    );
    const [start, tz, , error] = r.stdout.trim().split("|");
    expect(start).toBe("2026-12-14");
    expect(tz).toBe(`$(touch ${marker})`);
    expect(error).toBe(`${join(home, "settings.env")} line 2 is not a REVAMP_NAME=value line`);
    expect(() => readFileSync(marker)).toThrow();
  });

  it("lets an exported variable win over the file", () => {
    const home = scratch();
    const r = load(home, { REVAMP_DAILY_REPORT_START: "2026-11-30" }, "REVAMP_DAILY_REPORT_START=2026-12-14\n");
    expect(r.stdout.trim().split("|")[0]).toBe("2026-11-30");
  });
});

describe("S20 publication settings", () => {
  const recorder = join(REVAMP, "record-report.py");

  it.each(["fresh shell", "exported override"])("saves and records the same page in a %s", (mode) => {
    const home = scratch();
    const env = cleanEnv(home);
    const config = join(home, ".config", "revamp");
    mkdirSync(config, { recursive: true });
    const file = join(config, "settings.env");
    const marker = join(home, "ran");
    writeFileSync(file, `# report\nREVAMP_OTHER=$(touch ${marker})\nREVAMP_DAILY_REPORT_URL='${URL}'`);
    if (mode === "exported override") env.REVAMP_DAILY_REPORT_URL = "https://claude.ai/artifact/Other999";
    const url = env.REVAMP_DAILY_REPORT_URL ?? URL;
    const run = (input: string, ...args: string[]) =>
      spawnSync("python3", ["-I", ...args], { env, input, encoding: "utf8" });
    const save = run(PAGE, READER, "--saved", "v1");
    const record = run(JSON.stringify({ pivots_first: true, prs: [] }), recorder);
    expect([save.status, record.status], save.stderr + record.stderr).toEqual([0, 0]);
    expect(JSON.parse(run("", READER, url).stdout)).toMatchObject({
      url,
      version: "v1",
      pivots_first: true,
      prs: [],
    });
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses a bare PR array and preserves explicit pivot order in the receipt", () => {
    const home = scratch();
    const path = join(home, "receipt.json");
    const env = cleanEnv(home, { REVAMP_DAILY_REPORT_URL: URL, REVAMP_DAILY_REPORT: path });
    const record = (input: string) => spawnSync("python3", ["-I", recorder], { env, input, encoding: "utf8" });
    expect(record("[]").stderr).toContain("pivots_first");
    expect(existsSync(path)).toBe(false);
    expect(record(JSON.stringify({ pivots_first: false, prs: [] })).status).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).pivots_first).toBe(false);
  });

  it("appends publication history and keeps the receipt intact on invalid input (#1889)", () => {
    const home = scratch();
    const file = join(home, "daily.json");
    const record = (url: string, prs: unknown) =>
      spawnSync("python3", ["-I", recorder], {
        env: cleanEnv(home, { REVAMP_DAILY_REPORT: file, REVAMP_DAILY_REPORT_URL: url }),
        input: JSON.stringify({ pivots_first: true, prs }),
        encoding: "utf8",
      });
    const prs = [{ repo: "fixture/one", number: 7 }];
    expect(record("https://example.com/page", prs).status).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(record(URL, []).status).toBe(0);
    const first = JSON.parse(readFileSync(file, "utf8"));
    expect(first.history).toEqual([first.published]);
    expect(record(URL, prs).status).toBe(0);
    const before = readFileSync(file, "utf8");
    const latest = JSON.parse(before);
    expect(latest).toEqual({
      url: URL,
      published: latest.published,
      pivots_first: true,
      prs,
      history: [first.published, latest.published],
    });

    expect(record("https://claude.ai/artifact/Other999", prs).stderr).toContain("URL changed");
    for (const bad of [
      {},
      [{ repo: "bad", number: 1 }],
      [{ repo: "a/b", number: 0 }],
      [{ repo: "a/b", number: true }],
    ]) {
      expect(record(URL, bad).status).toBe(1);
      expect(readFileSync(file, "utf8")).toBe(before);
    }
  });

  it("reports the first malformed line in a custom file without writing either record", () => {
    const home = scratch();
    const file = join(home, "custom.env");
    const env = cleanEnv(home, { REVAMP_SETTINGS: file });
    writeFileSync(file, `REVAMP_DAILY_REPORT_URL=${URL}\ninvalid\n`);
    for (const args of [[recorder], [READER, "--saved", "v1"]]) {
      const result = spawnSync("python3", ["-I", ...args], { env, input: "[]", encoding: "utf8" });
      expect(result.stderr).toContain(`${file} line 2`);
      expect(result.status).toBe(1);
    }
    expect(existsSync(join(home, ".local", "state", "revamp"))).toBe(false);
  });
});

function reader(home: string, args: string[], input = PAGE) {
  return spawnSync("python3", ["-I", READER, ...args], {
    input,
    encoding: "utf8",
    env: cleanEnv(home, {
      REVAMP_DAILY_REPORT: join(home, "daily.json"),
      REVAMP_REPORT_VERSIONS: join(home, "versions.jsonl"),
    }),
  });
}

function receipt(home: string, published: string, url = URL) {
  writeFileSync(join(home, "daily.json"), JSON.stringify({ url, published, history: [published] }));
}

function versions(home: string, rows: object[]) {
  writeFileSync(join(home, "versions.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}

describe("S20 publication reader", () => {
  it("reports the latest page save time independently of the receipt (#1889)", () => {
    const home = scratch();
    versions(home, [
      { url: URL, version: "v1", saved: "2026-12-14T13:58:00Z" },
      { url: URL, version: "v2", saved: "2026-12-14T23:01:00Z", pivots_first: true, prs: [] },
    ]);
    receipt(home, "2026-12-14T23:05:00Z");
    const r = reader(home, [URL]);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual({
      url: URL,
      published: "2026-12-14T23:01:00Z",
      version: "v2",
      pivots_first: true,
      prs: [],
      saved: "2026-12-14T23:01:00Z",
    });
    expect(r.status).toBe(0);
  });

  it("reads pivot order and PRs from the saved page even when the receipt disagrees", () => {
    const home = scratch();
    const page = `Merged PRs\nexample/one#42 details\nexample/two#7\n${BLOCK}\nUpkeep\nPrivate prose\nPivots\nNone`;
    expect(reader(home, ["--saved", URL, "v1"], page).status).toBe(0);
    const log = readFileSync(join(home, "versions.jsonl"), "utf8");
    expect(log).not.toContain("Private prose");
    const published = JSON.parse(log).saved;
    writeFileSync(join(home, "daily.json"), JSON.stringify({ url: URL, published, pivots_first: true, prs: [] }));
    expect(JSON.parse(reader(home, [URL]).stdout)).toMatchObject({
      pivots_first: false,
      prs: [
        { repo: "example/one", number: 42 },
        { repo: "example/two", number: 7 },
      ],
    });
  });

  it.each([
    "",
    "Pivots\nMerged PRs\nUpkeep",
    "Pivots\nMerged PRs\nunknown\nUpkeep",
  ])("rejects incomplete page text without logging a save (%j)", (input) => {
    const home = scratch();
    expect(reader(home, ["--saved", URL, "v1"], input).status).toBe(1);
    expect(existsSync(join(home, "versions.jsonl"))).toBe(false);
  });

  it.each([
    [
      "a save with no page fields",
      [{ url: URL, version: "v1", saved: "2026-12-14T23:01:00Z" }],
      "2026-12-14T23:05:00Z",
      "missing page evidence",
    ],
    ["no version log", undefined, "2026-12-14T23:05:00Z", "no saved page version"],
    [
      "a receipt with no new save before it",
      [{ url: URL, version: "v1", saved: "2026-12-14T13:58:00Z" }],
      "2026-12-14T23:05:00Z",
      "within 30 minutes",
    ],
    [
      "a save after the receipt",
      [{ url: URL, version: "v1", saved: "2026-12-14T23:06:00Z" }],
      "2026-12-14T23:05:00Z",
      "within 30 minutes",
    ],
    [
      "a repeated version id",
      [
        { url: URL, version: "v1", saved: "2026-12-14T13:58:00Z" },
        { url: URL, version: "v1", saved: "2026-12-14T23:01:00Z" },
      ],
      "2026-12-14T23:05:00Z",
      "not a new, valid version id",
    ],
    [
      "a version that is not a string",
      [{ url: URL, version: null, saved: "2026-12-14T23:01:00Z" }],
      "2026-12-14T23:05:00Z",
      "not a new, valid version id",
    ],
  ])("fails on %s", (_name, rows, published, reason) => {
    const home = scratch();
    if (rows) versions(home, rows);
    receipt(home, published);
    const r = reader(home, [URL]);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain(reason);
    expect(r.status).toBe(1);
  });

  it("fails when the receipt names another page", () => {
    const home = scratch();
    versions(home, [{ url: URL, version: "v1", saved: "2026-12-14T23:01:00Z" }]);
    receipt(home, "2026-12-14T23:05:00Z", "https://claude.ai/artifact/Other999");
    expect(reader(home, [URL]).stderr).toContain("another page");
  });

  it("logs a save and refuses the same version id twice", () => {
    const home = scratch();
    expect(reader(home, ["--saved", URL, "v7"]).status).toBe(0);
    const row = JSON.parse(readFileSync(join(home, "versions.jsonl"), "utf8"));
    expect(row).toMatchObject({ url: URL, version: "v7" });
    expect(row.saved).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    const again = reader(home, ["--saved", URL, "v7"]);
    expect(again.status).toBe(1);
    expect(again.stderr).toContain("already logged");
    expect(reader(home, ["--saved", "https://example.com/page", "v8"]).stderr).toContain("private artifact link");
  });
});
