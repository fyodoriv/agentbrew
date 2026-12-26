import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const evaluator = fileURLToPath(new URL("replay.py", import.meta.url));
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function git(exec, repo, args) {
  const proc = exec(repo, [
    "git",
    "--no-replace-objects",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    ...args,
  ]);
  if (proc.error || proc.status !== 0) throw Error("Trial snapshot unavailable");
  return proc.stdout;
}

// Rebuild the trial index from the output, including ignored and untracked files.
// The index is disposable. Nothing reads it again after write-tree.
export function captureTree(exec, repo) {
  git(exec, repo, ["read-tree", "--empty"]);
  git(exec, repo, ["add", "-Af", "--", "."]);
  const tree = git(exec, repo, ["write-tree"]).trim();
  if (!objectId.test(tree)) throw Error("Invalid trial tree");
  return { exec, repo, tree };
}

export function replayTree({ exec, repo, tree }, expected, session, spawn = spawnSync) {
  if (!objectId.test(tree) || typeof session !== "string") return false;
  const listing = git(exec, repo, ["ls-tree", "-rz", tree]);
  if (!/^100644 blob (?:[a-f0-9]{40}|[a-f0-9]{64})\tsample\.txt\0$/.test(listing)) return false;
  const content = git(exec, repo, ["cat-file", "blob", `${tree}:sample.txt`]);
  if (content !== expected) return false;
  const home = mkdtempSync(join(tmpdir(), "pilot-replay-"));
  try {
    const result = spawn("python3", ["-I", "-B", evaluator], {
      cwd: home,
      env: { HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin" },
      input: JSON.stringify({ session, content }),
      encoding: "utf8",
      timeout: 15000,
    });
    return (
      !result.error && result.status === 0 && result.stdout === "skill-scoped-limits banned-items owner-text-warnings\n"
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
