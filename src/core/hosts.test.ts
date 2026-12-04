import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectOrcaHost, orcaHostCiLines, orcaHostLines } from "./hosts.js";

const INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.stablyai.orca</string>
  <key>CFBundleShortVersionString</key>
  <string>1.4.287</string>
</dict></plist>`;

describe("detectOrcaHost", () => {
  let home: string;
  let appPath: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "orca-host-"));
    appPath = join(home, "Applications", "Orca.app");
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function installApp(): void {
    mkdirSync(join(appPath, "Contents"), { recursive: true });
    writeFileSync(join(appPath, "Contents", "Info.plist"), INFO_PLIST);
  }

  it("reports the version, user data dir, and both Codex homes inside an Orca session", () => {
    installApp();
    const userData = join(home, "Library", "Application Support", "orca");
    mkdirSync(join(userData, "codex-runtime-home", "home"), { recursive: true });
    mkdirSync(join(home, ".codex"));

    const host = detectOrcaHost({
      env: { ORCA_APP_VERSION: "1.4.290", ORCA_USER_DATA_PATH: userData },
      home,
      appPaths: [appPath],
    });

    expect(host).toEqual({
      version: "1.4.290",
      inSession: true,
      appPath,
      userDataPath: userData,
      codexHomes: {
        system: { path: join(home, ".codex"), exists: true },
        orca: { path: join(userData, "codex-runtime-home", "home"), exists: true },
      },
      warnings: [],
    });
  });

  it("returns null when Orca is absent", () => {
    expect(detectOrcaHost({ env: {}, home, appPaths: [appPath] })).toBeNull();
  });

  it("warns when the Orca env is set but the app is missing", () => {
    const host = detectOrcaHost({
      env: { ORCA_APP_VERSION: "1.4.287" },
      home,
      appPaths: [appPath],
    });

    expect(host?.inSession).toBe(true);
    expect(host?.appPath).toBeUndefined();
    expect(host?.version).toBe("1.4.287");
    expect(host?.userDataPath).toBe(join(home, "Library", "Application Support", "orca"));
    expect(host?.warnings).toEqual([`Orca env is set, but Orca.app is not at ${appPath}`]);
  });

  it("reads the version from the app when not in an Orca session", () => {
    installApp();

    const host = detectOrcaHost({ env: {}, home, appPaths: [appPath] });

    expect(host?.version).toBe("1.4.287");
    expect(host?.inSession).toBe(false);
    expect(host?.codexHomes.orca).toEqual({
      path: join(home, "Library", "Application Support", "orca", "codex-runtime-home", "home"),
      exists: false,
    });
  });
});

describe("orcaHostLines and orcaHostCiLines", () => {
  const host = {
    version: "1.4.287",
    inSession: true,
    appPath: "/Applications/Orca.app",
    userDataPath: "/h/Library/Application Support/orca",
    codexHomes: {
      system: { path: "/h/.codex", exists: true },
      orca: { path: "/h/Library/Application Support/orca/codex-runtime-home/home", exists: false },
    },
    warnings: [],
  };

  it("prints the version, user data dir, and both Codex homes", () => {
    expect(orcaHostLines(host, "/h")).toEqual([
      "Orca 1.4.287 (in an Orca session)",
      "user data ~/Library/Application Support/orca",
      "Codex home (system) ~/.codex",
      "Codex home (Orca) ~/Library/Application Support/orca/codex-runtime-home/home (missing)",
    ]);
  });

  it("prints key=value lines for --ci", () => {
    expect(orcaHostCiLines(host)).toEqual([
      "host=orca version=1.4.287 session=1",
      "orca-user-data=/h/Library/Application Support/orca",
      "orca-codex-home-system=/h/.codex",
      "orca-codex-home-orca=/h/Library/Application Support/orca/codex-runtime-home/home",
    ]);
  });
});
