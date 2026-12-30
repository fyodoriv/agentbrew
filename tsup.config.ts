import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { build, defineConfig } from "tsup";

const pkg = JSON.parse(readFileSync("./package.json", "utf-8"));
const deps = Object.keys(pkg.dependencies ?? {});

function checkoutVersion(): { release: string; display: string } | null {
  if (process.env.AGENTBREW_BUILD_RELEASE === "1" || !lstatSync(".git", { throwIfNoEntry: false })) return null;

  const git = (args: string[]) =>
    execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }).trim();
  try {
    const releaseTags = git(["tag", "--list", "v*"])
      .split("\n")
      .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
    if (releaseTags.length === 0) return null;

    const description = git([
      "describe",
      "--tags",
      "--long",
      "--abbrev=7",
      ...releaseTags.flatMap((tag) => ["--match", tag]),
      "HEAD",
    ]);
    const match = /^v(\d+\.\d+\.\d+)-(\d+)-g([0-9a-f]+)$/.exec(description);
    if (!match) return null;
    const [, release, distance, commit] = match;
    return { release, display: distance === "0" ? release : `${release}+${distance}.${commit}` };
  } catch {
    return null;
  }
}

const stageOutput = process.env.AGENTBREW_BUILD_OUT_DIR;
const outDir = stageOutput ?? "dist";
if (stageOutput) {
  const stage = dirname(stageOutput);
  const stat = lstatSync(stage);
  if (
    resolve(stageOutput) !== stageOutput ||
    basename(stageOutput) !== "dist" ||
    dirname(stage) !== realpathSync(".") ||
    !/^\.agentbrew-build\.[a-zA-Z0-9]{8}$/.test(basename(stage)) ||
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    lstatSync(stageOutput, { throwIfNoEntry: false })
  ) {
    throw new Error("Unsafe build stage");
  }
}

export default defineConfig({
  define: { __AGENTBREW_CHECKOUT_VERSION__: JSON.stringify(checkoutVersion()) },
  entry: ["src/cli.ts", "src/project-context-task-backend.ts"],
  format: ["esm"],
  target: "node20",
  splitting: false,
  clean: true,
  outDir,
  dts: false,
  shims: true,
  // Bundle all third-party deps so the CLI works with plain `node dist/cli.js`
  noExternal: [...deps, /^@inquirer\//],
  banner: {
    js: [
      "#!/usr/bin/env node",
      'import { createRequire as __createRequire } from "module";',
      "const require = __createRequire(import.meta.url);",
    ].join("\n"),
  },
  onSuccess: async () => {
    if (process.platform === "darwin" && process.arch === "arm64") {
      const nativeDir = join(outDir, "native/darwin-arm64");
      mkdirSync(nativeDir, { recursive: true });
      if (!stageOutput) throw new Error("Native source builds require the verified staging entry: npm run build");
      copyFileSync(join(dirname(stageOutput), ".native", "checkup-run"), `${nativeDir}/checkup-run`);
    }
    copyFileSync("src/catalog.yaml", join(outDir, "catalog.yaml"));
    // catalog-overlay.yaml was extracted to the agentbrew-acme team overlay
    // repo (PR #987). Operators load it via `agentbrew team set <overlay-url>`;
    // the file no longer ships in agentbrew core.
    copyFileSync("src/sources.yaml", join(outDir, "sources.yaml"));
    copyFileSync("src/core/agents.yaml", join(outDir, "agents.yaml"));
    // The default telemetry key (src/core/telemetry.ts reads it beside cli.js).
    copyFileSync("src/core/telemetry-default-key.txt", join(outDir, "telemetry-default-key.txt"));
    cpSync("src/cli-commands", join(outDir, "cli-commands"), { recursive: true });
    cpSync("templates", join(outDir, "templates"), { recursive: true });
    // Built-in agent commands (/agentbrew); `agentbrew sync` deploys them (src/sync/command-sync.ts).
    cpSync("commands", join(outDir, "commands"), { recursive: true });
    // The synced watch runs outside the package, so include its YAML parser.
    const yamlLicense = readFileSync("node_modules/js-yaml/LICENSE", "utf-8");
    await build({
      config: false,
      entry: ["scripts/stuck-watch-precheck.mjs"],
      outDir: join(outDir, "scripts"),
      outExtension: () => ({ js: ".mjs" }),
      format: ["esm"],
      target: "node20",
      noExternal: ["js-yaml"],
      banner: { js: `/*! js-yaml\n${yamlLicense}\n*/` },
    });
    // `agentbrew status` compares this with the checkout HEAD to catch a
    // `git checkout` that was never followed by a rebuild.
    let commit: string | null = null;
    try {
      commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf-8" }).trim() || null;
    } catch {
      commit = null;
    }
    writeFileSync(join(outDir, "build-info.json"), `${JSON.stringify({ commit }, null, 2)}\n`);
  },
});
