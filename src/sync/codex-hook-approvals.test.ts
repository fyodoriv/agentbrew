import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkCodexHookApprovals } from "./codex-hook-approvals.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hook-review-"));
  vi.stubEnv("CODEX_HOME", join(root, "config"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function probe(mode: string) {
  const home = join(root, "config");
  mkdirSync(home);
  writeFileSync(join(home, "config.toml"), "# preserved");
  const binary = join(root, "codex");
  writeFileSync(
    binary,
    `#!${process.execPath}
const mode = ${JSON.stringify(mode)};
const fs = require("node:fs");
fs.writeFileSync(__dirname + "/pid", String(process.pid));
if (process.argv[2] !== "app-server") process.exit(1);
const reply = value => console.log(JSON.stringify(value));
let step = 0;
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {method,id,params} = JSON.parse(line);
  if (method !== ["initialize","initialized","hooks/list"][step++]) process.exit(2);
  if (method === "initialize") return reply({id,result:{userAgent:"fixture"}});
  if (method === "initialized") {
    if (id !== undefined) process.exit(3);
    return;
  }
  if (JSON.stringify(params.cwds) !== JSON.stringify([process.cwd()])) process.exit(4);
  if (mode === "exit") process.exit(1);
  if (mode === "silent") return;
  if (mode === "old") return reply({id,error:{code:-32601,message:"private detail"}});
  const hooks = [{enabled:true,trustStatus:"trusted"}, {enabled:true,trustStatus:"managed"},
    {enabled:false,trustStatus:"modified"}];
  if (mode === "pending") for(let i=0;i<14;i++) hooks.push({
    enabled:true,trustStatus:i<10?"modified":"untrusted",command:"bash '/fixture dir/task-"+i+".sh' --private"
  });
  reply({id,result:{data:[{cwd:process.cwd(),hooks,errors:mode==="error"?["private detail"]:[]}]}});
});
`,
    { mode: 0o755 },
  );
  const result = await checkCodexHookApprovals(binary, mode === "silent" ? 1000 : 3000);
  const pid = Number(readFileSync(join(root, "pid"), "utf8"));
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  expect(readdirSync(home)).toEqual(["config.toml"]);
  expect(readFileSync(join(home, "config.toml"), "utf8")).toBe("# preserved");
  expect(JSON.stringify(result)).not.toMatch(/fixture dir|bash|private/);
  return result;
}

it("counts changed and new enabled hooks and gives only filenames", async () => {
  const result = await probe("pending");
  expect(result).toMatchObject({ severity: "advisory", ok: false, count: 14 });
  expect(result.names).toEqual(Array.from({ length: 14 }, (_, i) => `task-${i}.sh`));
  expect(result.detail).toContain("/hooks");
  expect(result.detail).toContain("Review hooks");
});

it("reports zero for trusted, managed or disabled hooks", async () => {
  expect(await probe("trusted")).toMatchObject({ ok: true, count: 0 });
});

it.each(["old", "silent", "exit", "error"])("reports unavailable results and reaps the child: %s", async (mode) => {
  expect(await probe(mode)).toMatchObject({ ok: false, count: null, detail: expect.stringContaining("not checked") });
});

it("handles a missing executable", async () => {
  expect((await checkCodexHookApprovals(join(root, "missing"))).detail).toContain("not checked");
});
