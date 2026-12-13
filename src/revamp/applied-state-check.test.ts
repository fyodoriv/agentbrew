import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// The sync cutover gate (issue #1636): revamp/applied_state_check.py.
const CHECK = join(import.meta.dirname, "..", "..", "revamp", "applied_state_check.py");
const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function run(args: string[]) {
  return spawnSync("python3", ["-I", CHECK, ...args], { encoding: "utf8" });
}

function home(root: string, name: string, toml: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, ".codex"), { recursive: true });
  writeFileSync(join(dir, ".codex", "config.toml"), toml);
  return dir;
}

function scratch(): { root: string; spec: string } {
  const root = mkdtempSync(join(tmpdir(), "applied-state-"));
  roots.push(root);
  const spec = join(root, "spec.tsv");
  writeFileSync(
    spec,
    "# path\tkind\tvalue\n.codex/config.toml\tcomment\t# hand comment\n.codex/config.toml\tkey\tmodel\n",
  );
  return { root, spec };
}

describe("applied-state check for the sync cutover", () => {
  it("self-test catches every negative control and passes the positive ones", () => {
    const r = run(["--selftest"]);
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("negative controls detected: 12 of 12; positive controls equal: 2 of 2");
    expect(r.stdout).not.toContain("WRONG");
    expect(r.status).toBe(0);
  });

  it("passes two homes that differ only in key order and keep every seed item", () => {
    const { root, spec } = scratch();
    const a = home(root, "a", '# hand comment\nmodel = "m"\neffort = "high"\n');
    const b = home(root, "b", '# hand comment\neffort = "high"\nmodel = "m"\n');
    const r = run(["--seed-spec", spec, a, b]);
    expect(r.stdout.trim()).toBe("identical, every seed item kept");
    expect(r.status).toBe(0);
  });

  it("fails when both writers drop the same hand-written comment", () => {
    const { root, spec } = scratch();
    const a = home(root, "a", 'model = "m"\n');
    const b = home(root, "b", 'model = "m"\n');
    const r = run(["--seed-spec", spec, a, b]);
    expect(r.stdout.split("\n")).toEqual(
      expect.arrayContaining(["A .codex/config.toml:# hand comment", "B .codex/config.toml:# hand comment"]),
    );
    expect(r.status).toBe(1);
  });

  it("treats an unparsable output as a difference, not a crash", () => {
    const { root, spec } = scratch();
    const a = home(root, "a", '# hand comment\nmodel = "m"\n');
    const b = home(root, "b", "# hand comment\nmodel = \n");
    const r = run(["--seed-spec", spec, a, b]);
    expect(r.stdout).toContain(".codex/config.toml");
    expect(r.stdout).toContain("B .codex/config.toml:model");
    expect(r.status).toBe(1);
  });

  it("fails when both homes hold the same unparsable file (issue #1845)", () => {
    const { root } = scratch();
    const spec = join(root, "empty.tsv");
    writeFileSync(spec, "# no seed rows\n");
    const homes = ["a", "b"].map((name) => {
      const dir = join(root, name, ".config", "opencode");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "opencode.jsonc"), '{"x": 1,}\n');
      return join(root, name);
    });
    const r = run(["--seed-spec", spec, ...homes]);
    expect(r.stdout.trim()).toBe(".config/opencode/opencode.jsonc");
    expect(r.status).toBe(1);
  });

  it("refuses to run without a seed spec", () => {
    const r = run(["a", "b"]);
    expect(r.stderr).toContain("--seed-spec SPEC.tsv HOME_A HOME_B");
    expect(r.status).toBe(2);
  });
});
