import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkForAutoUpgrade } from "./auto-upgrade.js";
import { expandHome } from "./utils.js";

let dir: string;
let root: string;
const lines: string[] = [];
const output = (line: string) => lines.push(line);

function github(tag: string | undefined): void {
  const curl = join(dir, "bin", "curl");
  writeFileSync(curl, tag ? `#!/bin/sh\necho '{"tag_name":"${tag}"}'\n` : "#!/bin/sh\nexit 28\n");
  chmodSync(curl, 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agentbrew-notice-"));
  mkdirSync(join(dir, "bin"));
  root = join(dir, "Cellar", "agentbrew", "3.0.0", "libexec");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), '{"version":"3.0.0"}');
  vi.stubEnv("PATH", `${join(dir, "bin")}${delimiter}${process.env.PATH}`);
  rmSync(expandHome("~/.config/agentbrew/upgrade-check.json"), { force: true });
  lines.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("checkForAutoUpgrade", () => {
  it("names the command for a newer release, and asks GitHub once a day", () => {
    github("v3.1.5");
    checkForAutoUpgrade(output, root);
    github(undefined);
    checkForAutoUpgrade(output, root);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("3.0.0 → 3.1.5");
    expect(lines[0]).toContain("brew upgrade fyodoriv/tap/agentbrew");
  });

  it("stays silent when this is the newest release", () => {
    github("v3.0.0");
    checkForAutoUpgrade(output, root);
    expect(lines).toEqual([]);
  });

  it("defers another lookup for a day after an expired cache and a timeout", () => {
    const day = 24 * 60 * 60 * 1000;
    vi.useFakeTimers({ toFake: ["Date"] });
    github("v3.0.0");
    checkForAutoUpgrade(output, root);
    vi.setSystemTime(Date.now() + day);
    github(undefined);
    checkForAutoUpgrade(output, root);
    github("v3.1.5");
    checkForAutoUpgrade(output, root);
    expect(lines).toEqual([]);
    vi.setSystemTime(Date.now() + day);
    checkForAutoUpgrade(output, root);
    expect(lines[0]).toContain("3.0.0 → 3.1.5");
  });
});
