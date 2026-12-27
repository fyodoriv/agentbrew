import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nativePinWarning } from "./native-pins.js";

let root: string;
const upgrade = "brew upgrade fyodoriv/tap/agentbrew-hook";
const check = (mode: "sync" | "preview" | "doctor") => nativePinWarning(root, mode);
function file(name: string, text: string) {
  writeFileSync(join(root, name), text, { mode: 0o755 });
}
function release(version: string) {
  file(
    "Formula/agentbrew-hook.rb",
    `version "${version}"
  def install
    bin.install "agentbrew-hook"
  end`,
  );
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "native-pins-"));
  mkdirSync(join(root, "Formula"));
  vi.stubEnv("PATH", root);
  vi.stubEnv("AGENTBREW_HOOK_BIN", join(root, "agentbrew-hook"));
  vi.stubEnv("FIX", root);
  vi.stubEnv("BASH_ENV", "");
  vi.stubEnv("ENV", "");
  file(
    "agentbrew-hook",
    `#!/bin/sh
case "$1" in
  --version) echo 1.9.0 ;;
  pins) if [ ! -f "$FIX/upgraded" ]; then echo review; echo verify; fi ;;
esac`,
  );
  file(
    "brew",
    `#!/bin/sh
echo "$HOMEBREW_NO_AUTO_UPDATE $*" >> "$FIX/calls"
case "$1" in
  --repository) echo "$FIX" ;;
  upgrade) [ -f "$FIX/fail" ] && exit 1
    : > "$FIX/upgraded" ;;
esac`,
  );
  release("1.10.0");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("keeps matching sync and doctor silent without invoking brew", () => {
  file("upgraded", "");
  expect(check("sync")).toBeUndefined();
  expect(check("doctor")).toBeUndefined();
  expect(existsSync(join(root, "calls"))).toBe(false);
});

it("warns on drift without touching brew during doctor and preview", () => {
  const message = check("doctor");
  expect(message).toContain("2 hook");
  expect(message).toContain(upgrade);
  expect(check("preview")).toBe(message);
  expect(existsSync(join(root, "calls"))).toBe(false);
});

it("upgrades from newer local tap data and checks again", () => {
  expect(check("sync")).toBeUndefined();
  expect(readFileSync(join(root, "calls"), "utf8")).toBe(
    "1 --repository fyodoriv/tap\n1 upgrade fyodoriv/tap/agentbrew-hook\n",
  );
});

it.each(["missing", "equal", "older", "source", "failure", "still behind"])("keeps the warning for %s", (kind) => {
  if (kind === "missing") rmSync(join(root, "Formula/agentbrew-hook.rb"));
  if (kind === "equal") release("1.9.0");
  if (kind === "older") release("1.8.0");
  if (kind === "source") file("Formula/agentbrew-hook.rb", 'version "2.0.0"\n  def install\n    system "make"\n  end');
  if (kind === "failure") file("fail", "");
  if (kind === "still behind")
    file("agentbrew-hook", '#!/bin/sh\nif [ "$1" = --version ]; then echo 1.9.0; else echo review; fi');
  const message = check("doctor");
  expect(message).toContain(upgrade);
  expect(check("sync")).toBe(message);
  expect(readFileSync(join(root, "calls"), "utf8").includes("upgrade")).toBe(
    ["failure", "still behind"].includes(kind),
  );
});

it("gives the same single line for an older binary without pins", () => {
  file("agentbrew-hook", "#!/bin/sh\necho unsupported >&2\nexit 64");
  const message = check("sync");
  expect(message).toContain(upgrade);
  expect(message).not.toContain("\n");
  expect(check("doctor")).toBe(message);
});
