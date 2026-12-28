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
const all = discover();
const cached = groups.flatMap((group) => group.split(" "));
const remaining = all.filter((file) => !cached.includes(file));
// Run 4814 reached half the remaining Vitest time near src/revamp.
const left = remaining.filter((file) => file < "src/revamp");
const right = remaining.filter((file) => file >= "src/revamp");
const union = [...cached, ...left, ...right].sort();
if (new Set(union).size !== union.length || JSON.stringify(union) !== JSON.stringify(all)) {
  throw new Error("Test parts must cover every Vitest file exactly once");
}
const selected = { left, right }[part];
if (!selected?.length || JSON.stringify(discover(selected)) !== JSON.stringify(selected)) {
  throw new Error("Vitest selection differs from the planned part");
}
console.error(`Vitest ${part}: ${selected.length} files. Exact partition of ${all.length} files.`);
console.log(selected.join(" "));
