import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const home = homedir();
const hooks = spawnSync("git", ["config", "--path", "--get", "core.hooksPath"], { encoding: "utf8" });
if (hooks.status !== 0 && hooks.status !== 1) {
  console.error("Could not determine whether the dotfiles pre-push gate is installed.");
  process.exit(1);
}

const prePush = hooks.status === 0 ? resolve(hooks.stdout.trimEnd(), "pre-push") : undefined;
const requirePattern =
  prePush && existsSync(prePush) && existsSync(join(dirname(realpathSync(prePush)), "..", "lib", "oss-readiness.sh"));

const env = { ...process.env };
if (requirePattern) {
  delete env.OSS_READINESS_INTERNAL_PATTERN;
  delete env.OSS_READINESS_PRIVATE_EMAIL_PATTERN;
}

const result = spawnSync(
  process.execPath,
  ["node_modules/vitest/vitest.mjs", "run", "src/oss/", ...process.argv.slice(2)],
  {
    env: {
      ...env,
      // Give Vitest paths only. Its setup replaces HOME and clears overlay variables.
      OSS_READINESS_CHECK_CONTEXT: JSON.stringify({
        localFile: join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "oss-readiness", "oss-readiness.env"),
        overlayRoot: process.env.EXTRA_OVERLAY_ROOT,
        toolingRoot: join(process.env.DOTFILES_REPOS_DIR || join(home, "apps"), "tooling"),
        requirePattern: Boolean(requirePattern),
      }),
    },
    stdio: "inherit",
  },
);

if (result.error) console.error("Could not start the OSS readiness checks.");
process.exitCode = result.status ?? 1;
