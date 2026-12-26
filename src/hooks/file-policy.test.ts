import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { checkIndex, fileRules } from "./file-policy.js";
import { resolveManifest } from "./manifest.js";

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function staged() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "file-policy-")));
  folders.push(cwd);
  execFileSync("git", ["init", "-q"], { cwd });
  const path = join(cwd, "sample file.ts");
  writeFileSync(path, "// 2025-01-01 example\n");
  execFileSync("git", ["add", "--", path], { cwd });
  return { cwd, path };
}

const rules = fileRules(resolveManifest(process.cwd()).hooks);
it.each(rules)("replays the staged Write for $id and preserves its refusal", (rule) => {
  const { cwd, path } = staged();
  const seen: string[] = [];
  expect(() =>
    checkIndex(cwd, [rule], {}, (hook, event) => {
      seen.push(hook.id);
      expect(event.tool_name).toBe("Write");
      expect(event.hook_event_name).toBe(rule.event);
      expect(event.tool_input).toEqual({ file_path: path, content: "// 2025-01-01 example\n" });
      return 2;
    }),
  ).toThrow(rule.id);
  expect(seen).toEqual([rule.id]);
});

it("runs the actual timestamp guard on a shell-created file", () => {
  const { cwd } = staged();
  expect(() =>
    checkIndex(
      cwd,
      rules.filter((r) => r.id === "code-no-timestamps"),
      {},
    ),
  ).toThrow("code-no-timestamps");
});

it("refuses a partial stage before a disk-reading hook sees other bytes", () => {
  const { cwd, path } = staged();
  writeFileSync(path, "different");
  expect(() => checkIndex(cwd, rules, {})).toThrow("partially staged");
});

it.each([".env", ".env.local", "key.pem", "credentials.json"])("keeps %s out of replay", (name) => {
  const { cwd } = staged();
  writeFileSync(join(cwd, name), "fixture");
  execFileSync("git", ["add", "-f", "--", name], { cwd });
  expect(() => checkIndex(cwd, rules, {}, () => 0)).toThrow("Protected path");
});
