#!/usr/bin/env python3
import pathlib
import subprocess
import sys

vitest = ["npx", "vitest", "run"]
cases = {
    "2489": (
        "skill-plugins/workflow/new-project/templates/scripts/check-orphan-tests.mjs",
        "imports missing file", "imports an unavailable file",
        [*vitest, "src/skills/new-project-contract.test.ts", "-t", "checks source imports and placement"],
        "checks source imports and placement",
    ),
    "2486": (
        "src/mcp/mcp-git.ts",
        "export async function installMcpFromGit(gitUrl: string, options?: GitInstallOptions): Promise<void> {",
        'export async function installMcpFromGit(gitUrl: string, options?: GitInstallOptions): Promise<void> {\n  if (options?.name?.startsWith("overlap")) throw new Error("Synthetic installer refusal");',
        [*vitest, "src/mcp/mcp-git-install.test.ts", "-t", "N11 overlapping"],
        "child exited before ready",
    ),
    "2477": (
        "src/mcp/mcp-git.ts",
        "export function cloneOrUpdateRepo(",
        "function originalCloneOrUpdateRepo(",
        [*vitest, "src/mcp/mcp-git-ref.test.ts", "-t", "never acts on the repo"],
        "Synthetic clone refusal",
    ),
    "2475": (
        "src/plugins/claude-native-selected.ts",
        "native intent file mode is unknown", "synthetic mode refusal",
        [*vitest, "src/plugins/claude-native.test.ts", "-t", "refuses special file permissions"],
        "synthetic mode refusal",
    ),
    "2475-mask": (
        "src/plugins/claude-native-selected.ts",
        "invalid hook copy mask", "synthetic receipt mask refusal",
        [*vitest, "src/plugins/claude-native.test.ts", "-t", "refuses a receipt mask"],
        "synthetic receipt mask refusal",
    ),
    "2475-exec": (
        "src/plugins/claude-native-selected.ts",
        "    mode: file.mode & ~hookCopyMask,",
        "    mode: file.mode & ~hookCopyMask & ~0o077,",
        [*vitest, "src/plugins/claude-native.test.ts", "-t", "keeps a signed executable hook mode"],
        "keeps a signed executable hook mode",
    ),
    "2393": (
        "hooks/lib/pr-command-target.py", "deadline = time.monotonic() + 5", "deadline = time.monotonic() + 4",
        ["bash", "hooks/checks/pr-merge-preflight.test.sh"], "AssertionError",
    ),
    "2362": (
        "src/plugins/claude-native.ts",
        "const modules = options?.modules;",
        'const modules = options?.modules;\n  if (options?.certifyFullOutput) throw new Error("Synthetic early refusal");',
        [*vitest, "src/plugins/claude-native.test.ts", "-t", "preserves the owner and envelope"],
        "Synthetic early refusal",
    ),
    "2361": (
        "src/mcp/mcp-git.ts", "configure a credential helper", "configure Git credentials",
        [*vitest, "src/mcp/mcp-git-install.test.ts", "-t", "after the cache is gone"],
        "credential helper",
    ),
    "2360": (
        "scripts/verify-pr-closure-is-lossless.mjs",
        "const { target, base, paths } = prove(closed, survivor, context);",
        'const { target, base, paths } = prove(closed, survivor, context);\n  throw new Error("Synthetic verification refusal");',
        [*vitest, "src/scripts/verify-pr-preservation.test.ts", "-t", "accepts equal Git trees"],
        "accepts equal Git trees",
    ),
    "2359": (
        "skill-plugins/workflow/quota-sprint/scripts/reap.sh", 'selector="path:$path"',
        'exit 0\nselector="path:$path"',
        [*vitest, "src/skills/quota-sprint.test.ts", "-t", "reaps only eligible|continues reaping"],
        "reaps only eligible",
    ),
}
issue = sys.argv[1]
name, before, after, command, diagnostic = cases[issue]
file = pathlib.Path(name)
original = file.read_text()
if original.count(before) != 1:
    raise SystemExit(f"Control anchor for #{issue} is ambiguous or missing")
changed = original.replace(before, after)
if issue == "2477":
    changed += """
export function cloneOrUpdateRepo(...args: Parameters<typeof originalCloneOrUpdateRepo>) {
  if (args[1] === "gitdir-env") throw new Error("Synthetic clone refusal");
  return originalCloneOrUpdateRepo(...args);
}
"""
try:
    file.write_text(changed)
    result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=210)
    print(result.stdout)
    if result.returncode != 1 or diagnostic not in result.stdout or ("vitest" in command and "FAIL " not in result.stdout):
        raise SystemExit(f"Control #{issue} did not reach its expected failure")
    print(f"Confirmed red control for #{issue}")
finally:
    file.write_text(original)
