import { execFileSync } from "node:child_process";
import { relative } from "node:path";

// Use Vitest's own discovery, including its configured exclusions.
function discover(files) {
  const env = { ...process.env };
  if (files) env.VERIFY_TEST_FILES = files.join(" ");
  else delete env.VERIFY_TEST_FILES;
  const output = execFileSync(process.execPath, ["node_modules/vitest/vitest.mjs", "list", "--filesOnly", "--json"], {
    encoding: "utf8",
    env,
  });
  return JSON.parse(output)
    .map(({ file }) => relative(process.cwd(), file))
    .sort();
}

const [part, ...groups] = process.argv.slice(2);
const hosted = groups.at(-1) === "--run-hosted";
if (hosted) groups.pop();
const all = discover();
const cached = groups.flatMap((group) => group.split(" "));
const remaining = all.filter((file) => !cached.includes(file));
// Run 4814: move about 150 seconds to the existing hook runner.
const boundary = "src/i";
const hooks = remaining.filter((file) => file < boundary);
const verify = remaining.filter((file) => file >= boundary);
const union = [...cached, ...hooks, ...verify].sort();
if (new Set(union).size !== union.length || JSON.stringify(union) !== JSON.stringify(all)) {
  throw new Error("Test parts must cover every Vitest file exactly once");
}
const selected = { hooks, verify }[part];
if (!selected?.length || JSON.stringify(discover(selected)) !== JSON.stringify(selected)) {
  throw new Error("Vitest selection differs from the planned part");
}
console.error(`Vitest ${part}: ${selected.length} files. Exact partition of ${all.length} files.`);
// Finish timed tests, checkout builds, npm cache users and port listeners before starting
// any concurrent forks. The cacheable suites run separately in verify.sh.
const serial = new Set([
  "src/build-pipeline-guard.test.ts",
  "src/check-oss-command.test.ts",
  "src/cli-build-health.test.ts",
  "src/cli-version.test.ts",
  "src/core/events.test.ts",
  "src/core/telemetry-cli.test.ts",
  "src/core/telemetry-sink.test.ts",
  "src/core/telemetry.test.ts",
  "src/lint.test.ts",
  "src/mcp/git-candidate-env.test.ts",
  "src/revamp-usage-gaps.test.ts",
  "src/scripts/agent-perf.test.ts",
  "src/scripts/verify-cache.test.ts",
  "src/skills/skill-eval.test.ts",
  "src/source-build-capability.test.ts",
  "src/sync/agent-browser-window.test.ts",
  "src/verify-changed.test.ts",
  "src/worktree-deps.test.ts",
]);

function run(files, options) {
  if (!files.length) return;
  if (JSON.stringify(discover(files)) !== JSON.stringify(files)) {
    throw new Error("Vitest selection differs from the planned batch");
  }
  execFileSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", ...options], {
    stdio: "inherit",
    env: { ...process.env, VERIFY_TEST_FILES: files.join(" ") },
  });
}

if (hosted) {
  run(
    selected.filter((file) => serial.has(file)),
    ["--no-file-parallelism"],
  );
  run(
    selected.filter((file) => !serial.has(file)),
    ["--file-parallelism", "--maxWorkers=2", "--pool=forks", "--isolate"],
  );
} else {
  console.log(selected.join(" "));
}
