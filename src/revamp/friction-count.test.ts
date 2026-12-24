import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Issue #2705: the daily report shows only the count of new repeated failure groups.
const RECORDER = join(import.meta.dirname, "..", "..", "revamp", "record-report.py");
const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A stand-in agentsview that serves two pages of made-up patterns.
function setup() {
  const root = mkdtempSync(join(tmpdir(), "revamp-friction-"));
  roots.push(root);
  const fake = join(root, "agentsview");
  writeFileSync(
    fake,
    `#!/bin/sh
echo "$*" >> "${root}/calls"
echo "SECRET failure text" >&2
[ -e "${root}/off" ] && exit 1
case "$*" in
  "session list"*) [ -e "${root}/stale" ] && echo '{"sessions":[]}' || echo '{"sessions":[{}]}' ;;
  *patterns*--cursor*) cat "${root}/page2" ;;
  *patterns*) cat "${root}/page1" ;;
esac
`,
  );
  chmodSync(fake, 0o755);
  const state = join(root, "state.json");
  const pattern = (fingerprint: string, session_count: number) => ({
    fingerprint,
    session_count,
    title: "SECRET failure text",
  });
  const pages = (first: [string, number][], second: [string, number][]) => {
    writeFileSync(join(root, "page1"), JSON.stringify({ patterns: first.map((p) => pattern(...p)), next_cursor: "n" }));
    writeFileSync(join(root, "page2"), JSON.stringify({ patterns: second.map((p) => pattern(...p)), next_cursor: "" }));
  };
  const run = () =>
    spawnSync("python3", ["-I", RECORDER, "--friction"], {
      encoding: "utf8",
      env: { PATH: `${root}:${process.env.PATH}`, HOME: root, REVAMP_FRICTION_STATE: state },
    });
  const yesterday = () => {
    const saved = JSON.parse(readFileSync(state, "utf8"));
    writeFileSync(state, JSON.stringify({ ...saved, date: "2000-01-01" }));
  };
  return { root, state, pages, run, yesterday };
}

describe("daily failure count", () => {
  it("counts each repeated group once and prints no failure text", () => {
    const { state, pages, run, yesterday } = setup();
    pages(
      [
        ["a", 2],
        ["once", 1],
      ],
      [["b", 3]],
    );
    const first = run();
    expect([first.status, first.stdout, first.stderr]).toEqual([0, "New repeated failure groups: 2\n", ""]);
    expect(readFileSync(state, "utf8")).not.toContain("SECRET");
    expect(statSync(state).mode & 0o777).toBe(0o600);

    yesterday();
    // "once" now repeats; "a" and "b" were counted before.
    pages(
      [
        ["a", 4],
        ["once", 2],
      ],
      [["b", 3]],
    );
    expect(run().stdout).toBe("New repeated failure groups: 1\n");
  });

  it("runs the viewer once a day", () => {
    const { root, pages, run } = setup();
    pages([["a", 2]], []);
    run();
    const calls = readFileSync(join(root, "calls"), "utf8");
    expect(calls.split("\n")[0]).toBe("friction run --json");
    expect(run().stdout).toBe("New repeated failure groups: 1\n");
    expect(readFileSync(join(root, "calls"), "utf8")).toBe(calls);
  });

  it("reports no count and saves none when the archive has no recent session", () => {
    const { root, state, pages, run } = setup();
    pages([], []);
    writeFileSync(join(root, "stale"), "");
    const r = run();
    expect([r.status, r.stdout]).toEqual([1, ""]);
    expect(r.stderr).toContain("no session of the last 2 days");
    expect(existsSync(state)).toBe(false);
    expect(readFileSync(join(root, "calls"), "utf8")).toContain("session list --since 2d");

    rmSync(join(root, "stale"));
    pages([["a", 2]], []);
    expect(run().stdout).toBe("New repeated failure groups: 1\n");
  });

  it("says the count is not available when the viewer fails", () => {
    const { root, state, run } = setup();
    writeFileSync(join(root, "off"), "");
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not available");
    expect(r.stderr + r.stdout).not.toContain("SECRET");
    expect(existsSync(state)).toBe(false);
  });
});
