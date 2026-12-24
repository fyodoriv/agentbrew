import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadEvals } from "./validate.js";

const skills = join(resolve(import.meta.dirname, "../.."), "skill-plugins/workflow");
const reference = readFileSync(join(skills, "run-goal/references/orca-workers.md"), "utf8");
const handoff = readFileSync(join(skills, "handoff/SKILL.md"), "utf8");
const count = /```sh\n# coordinator-compactions[^\n]*\n([\s\S]*?)```/.exec(reference)?.[1] ?? "";

const home = mkdtempSync(join(tmpdir(), "compactions-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

function run(env: Record<string, string>): string {
  const result = spawnSync("bash", ["-c", count], {
    env: { PATH: process.env.PATH ?? "", HOME: home, ...env },
    encoding: "utf8",
  });
  return result.stdout.trim();
}

function log(dir: string, name: string, rows: object[]): void {
  mkdirSync(join(home, dir), { recursive: true });
  writeFileSync(join(home, dir, name), rows.map((row) => JSON.stringify(row)).join("\n"));
}

describe("coordinator handoff after 3 compactions (#2697)", () => {
  const boundary = { type: "system", subtype: "compact_boundary" };
  // A row that only quotes the mark, as a tool result does, must not count.
  const quoted = { type: "user", content: JSON.stringify(boundary) };

  it("counts Claude Code compactions from the transcript", () => {
    log(".claude/projects/repo", "three.jsonl", [boundary, quoted, boundary, boundary]);
    log(".claude/projects/repo", "none.jsonl", [quoted]);
    expect(run({ CLAUDE_CODE_SESSION_ID: "three" })).toBe("3");
    expect(run({ CLAUDE_CODE_SESSION_ID: "none" })).toBe("0");
  });

  it("counts Codex compactions, also under an inherited Claude session", () => {
    const compacted = { type: "compacted", payload: {} };
    log(".codex/sessions/2026/12/24", "rollout-2026-12-24-abc.jsonl", [
      compacted,
      { type: "response_item", payload: { text: JSON.stringify(compacted) } },
      compacted,
    ]);
    expect(run({ CODEX_THREAD_ID: "abc", CLAUDE_CODE_SESSION_ID: "three" })).toBe("2");
  });

  it("says unknown with no session id or no log", () => {
    expect(run({})).toBe("unknown");
    expect(run({ CLAUDE_CODE_SESSION_ID: "missing" })).toBe("unknown");
  });

  it("states the limit in both owners and closes only saved workers", () => {
    expect(reference).toContain("After 3 compactions, hand off and start a fresh chat.");
    expect(handoff).toMatch(/hands off after \*\*3 compactions\*\*/);
    const chats = reference.slice(reference.indexOf("## Finished worker chats")).replace(/\s+/g, " ");
    expect(chats).toContain("reported **and** its work is saved");
    expect(chats).toContain("worker-release --dispatch");
    expect(chats).toContain("worker-keep-open --dispatch");
  });

  it("keeps an eval for the handoff and one for closing workers", () => {
    const cases = loadEvals(join(skills, "run-goal")) as Array<{ prompt: string }>;
    const prompts = cases.map((entry) => entry.prompt);
    expect(prompts.filter((prompt) => prompt.includes("coordinator-compactions command prints 3"))).toHaveLength(1);
    expect(prompts.filter((prompt) => prompt.includes("Worker B: its worktree holds uncommitted"))).toHaveLength(1);
  });
});
