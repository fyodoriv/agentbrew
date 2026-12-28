import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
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

  function installApp(path = appPath, plist = INFO_PLIST): void {
    mkdirSync(join(path, "Contents"), { recursive: true });
    writeFileSync(join(path, "Contents", "Info.plist"), plist);
  }

  const darwin = "darwin" as const;

  it("reports the version, user data dir, and both Codex homes inside an Orca session", () => {
    installApp();
    const userData = join(home, "Library", "Application Support", "orca");
    mkdirSync(join(userData, "codex-runtime-home", "home"), { recursive: true });
    mkdirSync(join(home, ".codex"));

    const host = detectOrcaHost({
      env: { ORCA_APP_VERSION: "1.4.290", ORCA_USER_DATA_PATH: userData },
      home,
      appPaths: [appPath],
      platform: darwin,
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
    expect(detectOrcaHost({ env: {}, home, appPaths: [appPath], platform: darwin })).toBeNull();
  });

  it("warns when the Orca env is set but the app is missing", () => {
    const host = detectOrcaHost({
      env: { ORCA_APP_VERSION: "1.4.287" },
      home,
      appPaths: [appPath],
      platform: darwin,
    });

    expect(host?.inSession).toBe(true);
    expect(host?.appPath).toBeUndefined();
    expect(host?.version).toBe("1.4.287");
    expect(host?.userDataPath).toBe(join(home, "Library", "Application Support", "orca"));
    expect(host?.warnings).toEqual([`Orca env is set, but no Orca.app (com.stablyai.orca) is at ${appPath}`]);
  });

  it("reads the version from the app when not in an Orca session", () => {
    installApp();

    const host = detectOrcaHost({ env: {}, home, appPaths: [appPath], platform: darwin });

    expect(host?.version).toBe("1.4.287");
    expect(host?.inSession).toBe(false);
    expect(host?.codexHomes.orca).toEqual({
      path: join(home, "Library", "Application Support", "orca", "codex-runtime-home", "home"),
      exists: false,
    });
  });

  it("skips an app whose bundle ID is not Orca and keeps searching", () => {
    const impostor = join(home, "Stale", "Orca.app");
    installApp(impostor, INFO_PLIST.replace("com.stablyai.orca", "invalid.example").replace("1.4.287", "99.0"));
    installApp();

    const host = detectOrcaHost({ env: {}, home, appPaths: [impostor, appPath], platform: darwin });

    expect(host?.appPath).toBe(appPath);
    expect(host?.version).toBe("1.4.287");
  });

  it("returns null when the only app has the wrong bundle ID", () => {
    installApp(appPath, INFO_PLIST.replace("com.stablyai.orca", "invalid.example"));

    expect(detectOrcaHost({ env: {}, home, appPaths: [appPath], platform: darwin })).toBeNull();
  });

  it("finds a configured bundle outside an Orca session", () => {
    const custom = join(home, "Custom Apps", "Orca.app");
    installApp(custom);
    const env = { AGENTBREW_ORCA_APP_PATH: custom };
    const host = detectOrcaHost({ env, home, appPaths: [], platform: darwin });
    expect(host).toMatchObject({ appPath: custom, inSession: false, version: "1.4.287" });
  });

  it("uses the bundle containing the CLI even inside another .app directory", () => {
    const custom = join(home, "Outer.app", "Orca.app");
    installApp(custom);
    const env = { ORCA_CLI_BIN_DIR: join(custom, "Contents", "Resources", "bin") };
    expect(detectOrcaHost({ env, home, appPaths: [], platform: darwin })?.appPath).toBe(custom);
  });

  it("uses Windows roaming data for a version-only session", () => {
    const env = { ORCA_APP_VERSION: "1.4.287", APPDATA: join(home, "Redirected") };
    const host = detectOrcaHost({ env, home, platform: "win32" });
    expect(host?.userDataPath).toBe(join(env.APPDATA, "orca"));
    const fallback = detectOrcaHost({ env: { ORCA_APP_VERSION: "1" }, home, platform: "win32" });
    expect(fallback?.userDataPath).toBe(join(home, "AppData", "Roaming", "orca"));
  });

  it("finds a custom install from the Orca CLI env vars", () => {
    const custom = join(home, "Custom Apps", "Orca.app");
    installApp(custom);

    for (const env of [
      { ORCA_CLI_COMMAND: join(custom, "Contents", "Resources", "bin", "orca") },
      { ORCA_CLI_BIN_DIR: join(custom, "Contents", "Resources", "bin") },
    ]) {
      const host = detectOrcaHost({ env, home, appPaths: [appPath], platform: darwin });
      expect(host?.appPath).toBe(custom);
      expect(host?.version).toBe("1.4.287");
    }
  });

  it("expands ~ in ORCA_USER_DATA_PATH, with spaces in the path", () => {
    const userData = mkdtempSync(join(homedir(), "orca user data-"));
    try {
      mkdirSync(join(userData, "codex-runtime-home", "home"), { recursive: true });

      const host = detectOrcaHost({
        env: { ORCA_USER_DATA_PATH: `~/${basename(userData)}` },
        home,
        appPaths: [appPath],
        platform: darwin,
      });

      expect(host?.userDataPath).toBe(userData);
      expect(host?.codexHomes.orca).toEqual({ path: join(userData, "codex-runtime-home", "home"), exists: true });
    } finally {
      rmSync(userData, { recursive: true, force: true });
    }
  });

  it("uses the env hints but probes no app bundle on other platforms", () => {
    installApp();

    expect(detectOrcaHost({ env: {}, home, appPaths: [appPath], platform: "linux" })).toBeNull();
    const host = detectOrcaHost({
      env: { ORCA_APP_VERSION: "1.4.287" },
      home,
      appPaths: [appPath],
      platform: "linux",
    });
    expect(host?.appPath).toBeUndefined();
    expect(host?.version).toBe("1.4.287");
    expect(host?.userDataPath).toBe(join(home, ".config", "orca"));
    expect(host?.warnings).toEqual([]);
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
