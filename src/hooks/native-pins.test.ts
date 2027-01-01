import { execFileSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nativePinWarning } from "./native-pins.js";

let root: string;
const keg = "Cellar/agentbrew-hook/1.9.0/bin";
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
  mkdirSync(join(root, keg), { recursive: true });
  symlinkSync("Cellar", join(root, "cellar-link"));
  vi.stubEnv("PATH", root);
  vi.stubEnv("AGENTBREW_HOOK_BIN", join(root, "agentbrew-hook"));
  vi.stubEnv("FIX", root);
  vi.stubEnv("BASH_ENV", "");
  vi.stubEnv("ENV", "");
  file(
    `${keg}/agentbrew-hook`,
    `#!/bin/sh
case "$1" in
  --version) echo 1.9.0 ;;
  pins) if [ ! -f "$FIX/upgraded" ]; then echo review; echo verify; fi ;;
esac`,
  );
  symlinkSync(`${keg}/agentbrew-hook`, join(root, "agentbrew-hook"));
  file(
    "git",
    `#!/bin/sh
case "$1" in
  rev-parse) echo GIT_DIR; echo GIT_WORK_TREE; exit 0 ;;
  config) exit 1 ;;
esac
case "$GIT_SSH_COMMAND" in *BatchMode=yes*) ssh=batch ;; *) ssh=interactive ;; esac
echo "\${GIT_DIR+set}|\${GIT_WORK_TREE+set}|$GIT_TERMINAL_PROMPT|$ssh|$GIT_CEILING_DIRECTORIES" > "$FIX/pull-env"
echo "git $GIT_TERMINAL_PROMPT $*" >> "$FIX/calls"
[ ! -f "$FIX/next" ] || /bin/cp "$FIX/next" "$FIX/Formula/agentbrew-hook.rb"
[ ! -f "$FIX/offline" ] || exit 1
[ ! -f "$FIX/slow" ] || exec /bin/sleep 30`,
  );
  file(
    "brew",
    `#!/bin/sh
echo "$HOMEBREW_NO_AUTO_UPDATE $HOMEBREW_NO_INSTALL_CLEANUP $*" >> "$FIX/calls"
case "$1" in
  --cellar) echo "$FIX/cellar-link" ;;
  --repository) if [ -L "$FIX/tap" ]; then echo "$FIX/tap"; else echo "$FIX"; fi ;;
  upgrade) [ -f "$FIX/fail" ] && exit 1
    if [ -f "$FIX/remove" ]; then
      /bin/rm "$FIX/agentbrew-hook" || exit 1
      [ ! -f "$FIX/hang" ] || exec /bin/sleep 30
      [ ! -f "$FIX/blocked" ] || /bin/mkdir "$FIX/agentbrew-hook"
      [ -f "$FIX/broken" ] || exit 1
      /bin/ln -s broken "$FIX/agentbrew-hook"
      exit 0
    fi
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

it("refreshes a stale tap once and upgrades during the same sync", () => {
  file("next", readFileSync(join(root, "Formula/agentbrew-hook.rb"), "utf8"));
  release("1.9.0");
  expect(check("sync")).toBeUndefined();
  expect(readFileSync(join(root, "calls"), "utf8")).toBe(
    `1 1 --cellar\n1 1 --repository fyodoriv/tap\ngit 0 -C ${root} pull --ff-only --quiet\n1 1 upgrade fyodoriv/tap/agentbrew-hook\n`,
  );
});

it("isolates the tap pull from the caller repository and disables prompts", () => {
  vi.stubEnv("GIT_DIR", join(root, "caller/.git"));
  vi.stubEnv("GIT_WORK_TREE", join(root, "caller"));
  vi.stubEnv("GIT_SSH_COMMAND", "ssh");
  vi.stubEnv("GIT_SSH_VARIANT", "ssh");
  symlinkSync(root, join(root, "tap"));
  release("1.9.0");
  check("sync");
  expect(readFileSync(join(root, "pull-env"), "utf8")).toBe(`||0|batch|${dirname(fs.realpathSync(root))}\n`);
});

it.each(["offline", "slow", "source"])("keeps the warning after refresh (%s)", (kind) => {
  file("next", readFileSync(join(root, "Formula/agentbrew-hook.rb"), "utf8"));
  release("1.8.0");
  if (kind === "source") file("next", 'version "2.0.0"\n  def install\n    system "make"\n  end');
  else file(kind, "");
  expect(nativePinWarning(root, "sync", [], 500)).toBe(`2 hooks run slowly via Bash. Run: ${upgrade}`);
  expect(readFileSync(join(root, "calls"), "utf8")).toBe(
    `1 1 --cellar\n1 1 --repository fyodoriv/tap\ngit 0 -C ${root} pull --ff-only --quiet\n`,
  );
});

it("upgrades from newer local tap data and checks again", () => {
  expect(check("sync")).toBeUndefined();
  expect(readFileSync(join(root, "calls"), "utf8")).toBe(
    "1 1 --cellar\n1 1 --repository fyodoriv/tap\n1 1 upgrade fyodoriv/tap/agentbrew-hook\n",
  );
});

it.each([
  "manual",
  "Cellar/agentbrew-hook-extra/1.9.0",
  "Cellar/agentbrew-hook/bin",
  "escaped",
  "standalone",
])("only advises for a manually installed program (%s)", (folder) => {
  const link = join(root, "agentbrew-hook");
  rmSync(link);
  mkdirSync(join(root, folder), { recursive: true });
  const name = folder === "standalone" ? "agentbrew-hook" : `${folder}/agentbrew-hook`;
  file(name, readFileSync(join(root, keg, "agentbrew-hook"), "utf8"));
  if (folder === "escaped") {
    symlinkSync(join(root, name), join(root, keg, "manual"));
    symlinkSync(`${keg}/manual`, link);
  } else if (folder !== "standalone") symlinkSync(name, link);
  expect(check("sync")).toBe(`2 hooks run slowly via Bash. Run: ${upgrade}`);
  if (folder === "standalone") expect(existsSync(join(root, "calls"))).toBe(false);
  else expect(readFileSync(join(root, "calls"), "utf8")).toBe("1 1 --cellar\n");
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

it.each(["failure", "hang", "broken"])("restores the working PATH link after %s", (kind) => {
  vi.stubEnv("AGENTBREW_HOOK_BIN", undefined);
  file("remove", "");
  file(kind, "#!/bin/sh\nexit 1\n");
  const warning = nativePinWarning(root, "sync", [], 500);
  expect(warning).toContain("restored");
  expect(warning).toContain(upgrade);
  expect(warning).not.toContain("\n");
  expect(execFileSync("agentbrew-hook", ["--version"], { encoding: "utf8" }).trim()).toBe("1.9.0");
});

it("stops sync with a repair command when the link cannot be restored", () => {
  file("remove", "");
  file("blocked", "");
  expect(() => check("sync")).toThrow("brew reinstall fyodoriv/tap/agentbrew-hook");
});
