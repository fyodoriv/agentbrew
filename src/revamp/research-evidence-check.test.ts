import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// The research page evidence gate (issue #1630): revamp/research_evidence_check.py.
const CHECK = join(import.meta.dirname, "..", "..", "revamp", "research_evidence_check.py");
const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function page(...cells: string[]): string {
  const rows = cells.map((c, i) => `<tr><td>tool-${i}</td><td>${c}</td></tr>`).join("");
  return `<html><body><table>${rows}</table></body></html>`;
}

function run(html: string, ...flags: string[]) {
  const root = mkdtempSync(join(tmpdir(), "research-evidence-"));
  roots.push(root);
  const file = join(root, "page.html");
  writeFileSync(file, html);
  return spawnSync("python3", ["-I", CHECK, ...flags, file], { encoding: "utf8" });
}

describe("research page evidence check", () => {
  it("passes a verified cell that quotes a command and a date", () => {
    const r = run(page("verified 2026-12-04: <code>tool --version</code> gave 1.2.3"));
    expect(r.stdout).toContain("labelled cells: 1; with a command and a date: 1; gaps: 0");
    expect(r.status).toBe(0);
  });

  it("fails a verified cell with no command", () => {
    const r = run(page("verified 2026-12-04 in a scratch HOME"));
    expect(r.stdout).toContain("GAP\ttool-0\tverified\tno quoted command");
    expect(r.status).toBe(1);
  });

  it("fails an in-use cell with a command but no date", () => {
    const r = run(page("in use: <code>tool --version</code> gave 1.2.3"));
    expect(r.stdout).toContain("GAP\ttool-0\tin use\tno date");
    expect(r.status).toBe(1);
  });

  it("does not count a path, a lone word, or an arrow line as a command", () => {
    const r = run(page("verified 2026-12-04: <code>~/.claude.json</code> <code>ok</code> <code>a -&gt; b</code>"));
    expect(r.stdout).toContain("no quoted command");
    expect(r.status).toBe(1);
  });

  it("ignores unverified, not verified, a quoted status word and code spans", () => {
    const r = run(
      page(
        "unverified until the pilot",
        "behavior is not verified",
        "live &quot;verified&quot; results via <code>tool --results=verified</code>",
        "documented only",
      ),
    );
    expect(r.stdout).toContain("labelled cells: 0");
    expect(r.status).toBe(0);
  });

  it("ignores a label outside a table row", () => {
    const r = run("<html><body><h3>5. Migration state (verified)</h3></body></html>");
    expect(r.status).toBe(0);
  });

  it("lists each quoted command of a labelled cell as a TSV row", () => {
    const r = run(
      page("verified 2026-12-04: <code>tool --version</code> and <code>tool run x</code> wrote <code>~/.x</code>"),
      "--list",
    );
    expect(r.stdout).toBe("tool-0\tverified\ttool --version\ntool-0\tverified\ttool run x\n");
    expect(r.status).toBe(0);
  });

  it("exits 2 on a missing file and on no argument", () => {
    expect(spawnSync("python3", ["-I", CHECK, "/nonexistent/page.html"], { encoding: "utf8" }).status).toBe(2);
    expect(spawnSync("python3", ["-I", CHECK], { encoding: "utf8" }).status).toBe(2);
  });
});
