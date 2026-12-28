import { spawnSync } from "node:child_process";
import { mkdtempSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createStateManager } from "./core/state-manager.js";
import { defaultState, stateModuleDiskIO } from "./state.js";

it("keeps an intervening edit when a slow writer saves its own changes twice", () => {
  const slow = createStateManager(stateModuleDiskIO);
  const other = createStateManager(stateModuleDiskIO);
  stateModuleDiskIO.write({ ...defaultState(), agentfileSkills: ["old"] });
  const snapshot = slow.load()!;
  other.update((state) => {
    state.declinedMcpServers = ["example"];
  });
  delete snapshot.agentfileSkills;
  slow.save(snapshot);
  expect(snapshot.declinedMcpServers).toEqual(["example"]);
  other.update((state) => {
    delete state.declinedMcpServers;
    state.externalMcpServers = ["second"];
  });
  snapshot.catalogVersion = "2.0.0";
  slow.save(snapshot);
  const saved = stateModuleDiskIO.read();
  expect(saved).toMatchObject({ externalMcpServers: ["second"], catalogVersion: "2.0.0" });
  expect(saved).not.toHaveProperty("declinedMcpServers");
  expect(saved).not.toHaveProperty("agentfileSkills");
});

it.each([
  ["status", "--ci"],
  ["status"],
  ["init", "--skip-install", "--skip-sync"],
])("names the required helper and installation command in %s %s", (...args) => {
  const home = mkdtempSync(join(homedir(), "status-"));
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    env: { HOME: home, PATH: home, AGENTBREW_EVENTS: "0", DO_NOT_TRACK: "1" },
    encoding: "utf8",
    timeout: 15000,
  });
  expect(result.error).toBeUndefined();
  if (args.includes("--ci")) expect(result.status).toBe(1);
  expect(result.stdout + result.stderr).toContain("brew install jq");
}, 20000);

it("refuses a hook with a single installation hint when jq is absent", () => {
  const home = mkdtempSync(join(homedir(), "hook-"));
  symlinkSync("/usr/bin/dirname", join(home, "dirname"));
  const result = spawnSync("/bin/bash", ["hooks/checks/selectors-pure.sh"], {
    env: { HOME: home, PATH: home },
    encoding: "utf8",
    input: "{}",
  });
  expect(result.status).toBe(2);
  expect(result.stderr.match(/brew install jq/g)).toHaveLength(1);
});
