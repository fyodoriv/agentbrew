import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const scripts = resolve(import.meta.dirname, "..", "scripts");

/** A scratch repo root with one script, and a folder of fake tools first on PATH. */
function fixture(script: string): { root: string; bin: string; run: (args: string[]) => ReturnType<typeof spawnSync> } {
  const root = mkdtempSync(join(tmpdir(), "hook-build-"));
  const bin = join(root, "bin");
  mkdirSync(join(root, "scripts"));
  mkdirSync(bin);
  copyFileSync(join(scripts, script), join(root, "scripts", script));
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: join(root, "calls") };
  delete env.BASH_ENV;
  delete env.ENV;
  const run = (args: string[]) =>
    spawnSync("bash", [join(root, "scripts", script), ...args], { env, encoding: "utf8" });
  return { root, bin, run };
}

function fake(bin: string, name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

/** A Linux host whose cargo "builds" a file that cannot run, stamped with `stamped`. */
function linuxHost(stamped: string, signed = true) {
  // The magic number of the CodeDirectory in a Mach-O code signature.
  const signature = signed ? "\\372\\336\\014\\002" : "";
  const f = fixture("build-agentbrew-hook.sh");
  fake(f.bin, "uname", "echo Linux");
  fake(
    f.bin,
    "cargo",
    `echo "$* target=$MACOSX_DEPLOYMENT_TARGET" >> "$CALLS"
out="${f.root}/rust/agentbrew-hook/target/aarch64-apple-darwin/release"
mkdir -p "$out"
printf '\\317\\372\\355\\376\\0agentbrew-hook-version=${stamped};\\0${signature}' > "$out/agentbrew-hook"`,
  );
  return f;
}

describe("build-agentbrew-hook.sh for Apple silicon on Linux", () => {
  it("cross-builds with cargo zigbuild and reads the version from the file", () => {
    const f = linuxHost("1.2.3");
    const got = f.run(["1.2.3", "aarch64-apple-darwin", join(f.root, "out")]);

    expect(got.stderr).toBe("");
    expect(got.status).toBe(0);
    const archive = join(f.root, "out", "agentbrew-hook-1.2.3-aarch64-apple-darwin.tar.gz");
    expect(got.stdout).toBe(`${archive}\n`);
    expect(existsSync(archive)).toBe(true);
    const calls = readFileSync(join(f.root, "calls"), "utf8");
    expect(calls).toMatch(/^zigbuild --locked --offline --release --target aarch64-apple-darwin .*target=11\.0$/m);
  });

  it("writes no archive when the file carries another version", () => {
    const f = linuxHost("1.2.30");
    const got = f.run(["1.2.3", "aarch64-apple-darwin", join(f.root, "out")]);

    expect(got.status).toBe(1);
    expect(got.stderr).toContain("expected '1.2.3'");
    expect(existsSync(join(f.root, "out"))).toBe(false);
  });

  it("writes no archive when the file has no code signature", () => {
    const f = linuxHost("1.2.3", false);
    const got = f.run(["1.2.3", "aarch64-apple-darwin", join(f.root, "out")]);

    expect(got.status).toBe(1);
    expect(got.stderr).toContain("no code signature");
    expect(existsSync(join(f.root, "out"))).toBe(false);
  });
});

describe("install-mac-cross-tools.sh", () => {
  it("unpacks nothing when a download does not match its SHA-256", () => {
    const f = fixture("install-mac-cross-tools.sh");
    fake(f.bin, "curl", `while [ "$1" != --output ]; do shift; done; echo tampered > "$2"`);
    fake(f.bin, "sha256sum", "exit 1");
    fake(f.bin, "tar", `echo tar >> "$CALLS"`);
    const got = f.run([join(f.root, "tools")]);

    expect(got.status).toBe(1);
    expect(got.stderr).toContain("wrong SHA-256");
    expect(got.stdout).toBe("");
    expect(existsSync(join(f.root, "calls"))).toBe(false);
  });
});
