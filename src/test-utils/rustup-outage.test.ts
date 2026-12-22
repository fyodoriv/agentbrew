import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hostRustupPin, provisionedRustupEnv, startDistributionOutage } from "./rustup-outage.js";

const roots: string[] = [];
function scratch(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rustup-outage-test-")));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Rustup outage helpers", () => {
  it("pins a Rustup proxy to the host toolchain and Rustup home", () => {
    const bin = join(scratch(), "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "rustup"), "#!/bin/sh\n", { mode: 0o755 });
    symlinkSync(join(bin, "rustup"), join(bin, "cargo"));
    const run = (command: string, args: string[]) => {
      expect([command, args]).toEqual([join(bin, "rustup"), ["show", "active-toolchain"]]);
      return "stable-aarch64-apple-darwin (default)\n";
    };
    const pin = hostRustupPin(join(bin, "cargo"), "/host/home", {}, run);
    expect(pin).toEqual({ rustupHome: "/host/home/.rustup", toolchain: "stable-aarch64-apple-darwin" });
    expect(hostRustupPin(join(bin, "cargo"), "/host/home", { RUSTUP_HOME: "/elsewhere" }, run)?.rustupHome).toBe(
      "/elsewhere",
    );
  });

  it("pins Homebrew's proxy, a file of its own beside rustup", () => {
    const bin = join(scratch(), "bin");
    mkdirSync(bin);
    for (const name of ["rustup", "cargo"]) writeFileSync(join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
    const pin = hostRustupPin(join(bin, "cargo"), "/host/home", {}, () => "stable-x (default)\n");
    expect(pin?.toolchain).toBe("stable-x");
  });

  it("does not pin a Cargo that is not a Rustup proxy", () => {
    const bin = join(scratch(), "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "cargo"), "#!/bin/sh\n", { mode: 0o755 });
    expect(
      hostRustupPin(join(bin, "cargo"), "/host/home", {}, () => {
        throw new Error("must not run");
      }),
    ).toBeNull();
  });

  it("points every Rustup download host at the outage and disables auto install", () => {
    const env = provisionedRustupEnv({ rustupHome: "/r", toolchain: "stable-x" }, { url: "http://127.0.0.1:1" });
    expect(env).toEqual({
      RUSTUP_HOME: "/r",
      RUSTUP_TOOLCHAIN: "stable-x",
      RUSTUP_AUTO_INSTALL: "0",
      RUSTUP_DIST_SERVER: "http://127.0.0.1:1",
      RUSTUP_UPDATE_ROOT: "http://127.0.0.1:1",
    });
    expect(provisionedRustupEnv(null, { url: "http://127.0.0.1:1" })).not.toHaveProperty("RUSTUP_HOME");
  });

  it("counts requests that reach the outage endpoint", async () => {
    const outage = await startDistributionOutage(join(scratch(), "requests.log"));
    try {
      expect(outage.requests()).toBe(0);
      const response = await fetch(`${outage.url}/dist/channel-rust-stable.toml`);
      expect(response.status).toBe(503);
      expect(outage.requests()).toBe(1);
    } finally {
      outage.stop();
    }
  });
});
