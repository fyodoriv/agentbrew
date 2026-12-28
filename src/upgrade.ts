import chalk from "chalk";
import semver from "semver";
import {
  currentVersion,
  type InstallKind,
  installKind,
  latestRelease,
  PACKAGE_ROOT,
  upgradeCommand,
} from "./release.js";

interface UpgradeResult {
  currentVersion: string | undefined;
  latestVersion: string | undefined;
  updateAvailable: boolean;
  method: InstallKind;
}

/** Compare this install with the newest GitHub release and name the command that gets it. */
export async function upgrade(options: { check?: boolean; root?: string } = {}): Promise<UpgradeResult> {
  const root = options.root ?? PACKAGE_ROOT;
  const method = installKind(root);
  const current = currentVersion(root);

  console.log(chalk.bold("\nagentbrew upgrade\n"));
  console.log(`  Current version: ${chalk.cyan(current ?? "unknown")}`);
  console.log(`  Install method:  ${chalk.dim(method)}`);

  const latest = latestRelease(5);
  const updateAvailable = latest !== undefined && (current === undefined || semver.gt(latest, current));
  const result = { currentVersion: current, latestVersion: latest, updateAvailable, method };

  if (!latest) {
    console.log(chalk.yellow("\n  Could not reach GitHub, so the newest release is unknown (npm gets no releases)."));
  } else {
    console.log(`  Latest release:  ${chalk.cyan(latest)}`);
    if (!updateAvailable) {
      console.log(chalk.green("\n  ✓ Already up to date.\n"));
      return result;
    }
  }
  const next = upgradeCommand(root, latest);
  // With no release number there is no npm command to give, only the release page.
  const verb = next.startsWith("https://") ? "open" : "run";
  console.log(`\n  To get the newest release, ${verb}:\n  ${chalk.cyan(next)}\n`);
  return result;
}
