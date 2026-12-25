import { describe, expect, it } from "vitest";
import { memoryDaemonEnvironment } from "./constants.js";
import { compareLoadedMemoryJob, type MemoryDaemonPlist } from "./launchagent.js";

// Pure parser tests on fixture text. They run on every platform, unlike the
// macOS-only install tests in launchagent-upgrade-guard.test.ts.

const HOME = "/fixture/home";
const PLIST = `${HOME}/Library/LaunchAgents/fixture.memory.plist`;
const ARGS = ["/fixture/uvx", "--from", "fixture-spec", "server"];

const saved: MemoryDaemonPlist = {
  ProgramArguments: ARGS,
  StandardOutPath: `${HOME}/logs/out.log`,
  StandardErrorPath: `${HOME}/logs/err.log`,
  ThrottleInterval: 10,
  EnvironmentVariables: { PATH: "/fixture/bin", LANG: "en_US.UTF-8" },
};

interface Overrides {
  properties?: string;
  env?: Record<string, string>;
  inherited?: string;
  extra?: string;
  replace?: [string, string];
}

function job(overrides: Overrides = {}): string {
  const env = { HOME, PATH: "/fixture/bin", LANG: "en_US.UTF-8", ...memoryDaemonEnvironment(HOME), ...overrides.env };
  const envLines = Object.entries(env)
    .map(([key, value]) => `\t\t${key} => ${value}\n`)
    .join("");
  const text =
    `\tpath = ${PLIST}\n\tprogram = ${ARGS[0]}\n\tworking directory = ${HOME}\n` +
    `\tstdout path = ${saved.StandardOutPath}\n\tstderr path = ${saved.StandardErrorPath}\n` +
    `\tminimum runtime = 10\n\tproperties = ${overrides.properties ?? "keepalive | runatload | inferred program"}\n` +
    `\targuments = {\n${ARGS.map((arg) => `\t\t${arg}\n`).join("")}\t}\n` +
    `\tenvironment = {\n${envLines}\t}\n\tinherited environment = {\n${overrides.inherited ?? ""}\t}\n` +
    `\tdefault environment = {\n\t}\n${overrides.extra ?? ""}`;
  return overrides.replace ? text.replace(...overrides.replace) : text;
}

const compare = (stdout: string) => compareLoadedMemoryJob(stdout, saved, HOME, PLIST);

describe("compareLoadedMemoryJob", () => {
  it("accepts the job as launchd prints it today", () => {
    expect(compare(job())).toBeUndefined();
  });

  it("accepts the launch constraint words newer macOS adds (#2453)", () => {
    const properties = "keepalive | runatload | inferred program | managed LWCR | has LWCR";
    expect(compare(job({ properties }))).toBeUndefined();
  });

  it("accepts a property word it has never seen", () => {
    expect(compare(job({ properties: "keepalive | runatload | some future word" }))).toBeUndefined();
  });

  it.each([
    ["keepalive is missing", { properties: "runatload | inferred program" }, "properties (keepalive)"],
    ["runatload is missing", { properties: "keepalive | inferred program" }, "properties (runatload)"],
    [
      "there is no properties line",
      { replace: ["\tproperties =", "\tnotes ="] as [string, string] },
      "properties (keepalive)",
    ],
    [
      "minimum runtime differs",
      { replace: ["minimum runtime = 10", "minimum runtime = 30"] as [string, string] },
      "minimum runtime",
    ],
    [
      "program differs",
      { replace: ["\tprogram = /fixture/uvx", "\tprogram = /fixture/other"] as [string, string] },
      "program",
    ],
    ["stdout path differs", { replace: ["stdout path = ", "stdout path = /x"] as [string, string] }, "stdout path"],
    ["stderr path differs", { replace: ["stderr path = ", "stderr path = /x"] as [string, string] }, "stderr path"],
    ["an argument differs", { replace: ["\t\tserver\n", "\t\tother\n"] as [string, string] }, "arguments"],
  ] satisfies [string, Overrides, string][])("blocks when %s and names the field", (_label, overrides, field) => {
    expect(compare(job(overrides))).toBe(`${field} differs from the saved plist`);
  });

  it("blocks a job that sets a root directory", () => {
    expect(compare(job({ extra: "\troot directory = /fixture/other\n" }))).toBe("the job sets a root directory");
  });

  it("blocks a job loaded from another plist path", () => {
    expect(compare(job({ replace: [`path = ${PLIST}`, "path = /fixture/other.plist"] }))).toBe(
      "the job was loaded from a different plist path",
    );
  });

  it("blocks a job with a foreign HOME or working directory", () => {
    expect(compare(job({ env: { HOME: "/fixture/other" } }))).toBe("environment HOME is not your home folder");
    expect(compare(job({ replace: [`working directory = ${HOME}`, "working directory = /fixture/other"] }))).toBe(
      "working directory is not your home folder",
    );
  });

  it("names the environment variable that differs, without printing its value", () => {
    const reason = compare(job({ env: { PATH: "/fixture/secret-path" } }));
    expect(reason).toBe("environment PATH differs from the saved plist");
    expect(compare(job({ env: { MCP_BACKUP_INTERVAL: "hourly" } }))).toBe(
      "environment MCP_BACKUP_INTERVAL differs from the value agentbrew sets",
    );
    expect(compare(job({ env: { PYTHONPATH: "/fixture/py" } }))).toBe(
      "environment sets PYTHONPATH, which agentbrew does not",
    );
    expect(compare(job({ env: { MCP_EXTRA: "1" } }))).toBe("environment sets MCP_EXTRA, which agentbrew does not");
  });

  it("accepts an MCP key that both the job and the saved plist lack (an older agentbrew job)", () => {
    const withoutKey = job({ replace: ["\t\tMCP_BOOTSTRAP_MAX_TOKENS => 1536\n", ""] });
    expect(compare(withoutKey)).toBeUndefined();
  });

  it("names an MCP key that the saved plist sets but the job lacks", () => {
    const withoutKey = job({ replace: ["\t\tMCP_BOOTSTRAP_MAX_TOKENS => 1536\n", ""] });
    const savedWithKey = {
      ...saved,
      EnvironmentVariables: { ...(saved.EnvironmentVariables as object), MCP_BOOTSTRAP_MAX_TOKENS: "1536" },
    };
    expect(compareLoadedMemoryJob(withoutKey, savedWithKey, HOME, PLIST)).toBe(
      "environment MCP_BOOTSTRAP_MAX_TOKENS differs from the value agentbrew sets",
    );
  });

  it("blocks memory variables inherited from launchd", () => {
    expect(compare(job({ inherited: "\t\tMCP_MEMORY_SQLITE_PATH => /fixture/db\n" }))).toBe(
      "the inherited environment sets a memory or Python path variable",
    );
  });

  it("blocks when the saved plist cannot be read", () => {
    expect(compareLoadedMemoryJob(job(), undefined, HOME, PLIST)).toBe("the saved plist has no EnvironmentVariables");
    expect(compareLoadedMemoryJob(job(), { EnvironmentVariables: saved.EnvironmentVariables }, HOME, PLIST)).toBe(
      "the saved plist has no readable ProgramArguments",
    );
  });
});
