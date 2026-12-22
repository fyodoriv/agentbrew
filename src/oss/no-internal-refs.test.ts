import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readOssReadinessEnv, requireOssPattern } from "./oss-readiness-env.js";
import { listTrackedFiles } from "./tracked-files.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const BINARY_SNIFF_BYTES = 8000;

function readEnvFile(path: string): string | undefined {
  const config = readOssReadinessEnv(path);
  if (!config || (config.OSS_READINESS_REPO && config.OSS_READINESS_REPO !== "agentbrew")) return undefined;
  return requireOssPattern(config, "OSS_READINESS_INTERNAL_PATTERN", path);
}

type CheckContext = {
  localFile?: string;
  overlayRoot?: string;
  toolingRoot?: string;
  requirePattern?: boolean;
};

function findConfiguredPattern(): string | undefined {
  const inherited = process.env.OSS_READINESS_INTERNAL_PATTERN;
  const explicit = process.env.OSS_READINESS_ENV_FILE;
  if (explicit) {
    const pattern = readEnvFile(explicit);
    if (!pattern) throw new Error("The configured OSS readiness pattern file is missing or for another repo.");
    return pattern;
  }
  if (inherited?.trim()) return inherited;

  const context: CheckContext = JSON.parse(process.env.OSS_READINESS_CHECK_CONTEXT ?? "{}");
  const local = context.localFile ?? join(homedir(), ".config", "oss-readiness", "oss-readiness.env");
  const overlay = context.overlayRoot ? join(context.overlayRoot, "oss-readiness.env") : undefined;
  for (const file of [local, overlay, ...listSiblingEnvFiles(context.toolingRoot)]) {
    if (!file) continue;
    const pattern = readEnvFile(file);
    if (pattern) return pattern;
  }
  if (context.requirePattern) {
    throw new Error("The dotfiles pre-push gate requires a private-reference scan, but no pattern file was found.");
  }
  return undefined;
}

function listSiblingEnvFiles(root = join(homedir(), "apps", "tooling")): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => join(root, entry.name, "oss-readiness.env"))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Could not list sibling OSS readiness pattern files.");
  }
}

function isBinary(content: Buffer): boolean {
  return content.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

/**
 * Join string-literal pieces so a name split to dodge the scan still matches.
 * Covers template pieces (`${"a"}${"b"}`) and concatenation (`"a" + "b"`).
 */
function joinSplitStringLiterals(text: string): string {
  return text.replace(/\$\{\s*(["'])((?:\\.|(?!\1)[^\\\n])*)\1\s*\}/g, "$2").replace(/["'`]\s*\+\s*["'`]/g, "");
}

function findOffenders(pattern: RegExp): string[] {
  const offenders: string[] = [];
  let paths: string[];
  try {
    paths = listTrackedFiles(REPO_ROOT);
  } catch {
    throw new Error("Could not list tracked files for the private-reference scan.");
  }
  for (const relativePath of paths) {
    let buffer: Buffer;
    try {
      buffer = readFileSync(join(REPO_ROOT, relativePath));
    } catch {
      throw new Error(`Could not read tracked file for the private-reference scan: ${relativePath}`);
    }
    if (isBinary(buffer)) continue;
    const text = buffer.toString("utf-8");
    const joined = joinSplitStringLiterals(text);
    if (pattern.test(text) || (joined !== text && pattern.test(joined))) offenders.push(relativePath);
  }
  return offenders;
}

describe("the configured private-pattern file", () => {
  const fixtures: string[] = [];
  const key = "OSS_READINESS_INTERNAL_PATTERN";

  function fixture(content: string): string {
    const root = mkdtempSync(join(tmpdir(), "oss-pattern-"));
    fixtures.push(root);
    const file = join(root, "oss-readiness.env");
    writeFileSync(file, content);
    return file;
  }

  afterEach(() => {
    for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["plain", `${key}=fixture-one`, "fixture-one"],
    ["export", `export ${key}=fixture-one`, "fixture-one"],
    ["single quotes", `${key}='fixture-one'`, "fixture-one"],
    ["double quotes", `${key}="fixture-one"`, "fixture-one"],
    ["indented CRLF", `  export ${key}="fixture-one"  \r\n`, "fixture-one"],
    ["append", `${key}=fixture-one\nexport ${key}="\${${key}:-}|fixture-two"`, "fixture-one|fixture-two"],
  ])("reads a %s pattern", (_form, content, expected) => {
    expect(readEnvFile(fixture(content))).toBe(expected);
  });

  it.each(['""', '"   "', "   "])("fails when an existing file has no pattern (%j)", (value) => {
    const file = fixture(`# fixture comment\n${key}=${value}`);
    expect(() => readEnvFile(file)).toThrow(file);
  });

  it("skips an absent file and a file for another repo", () => {
    const other = fixture("export OSS_READINESS_REPO=example-repo\n");
    expect(readEnvFile(other)).toBeUndefined();
    expect(readEnvFile(`${other}.absent`)).toBeUndefined();
  });
});

describe("joinSplitStringLiterals", () => {
  it("joins template and concatenation pieces so a split term matches", () => {
    const fakeTerm = /exampleorg/i;
    const source = ['const dir = `dotfiles-${"example"}${"org"}`;', "const name = 'example' +\n  \"org\";"].join("\n");

    expect(fakeTerm.test(source)).toBe(false);
    const joined = joinSplitStringLiterals(source);
    expect(joined).toContain("dotfiles-exampleorg");
    expect(joined).toContain("const name = 'exampleorg\";");
  });

  it("leaves ordinary code unchanged", () => {
    const source = 'const total = count + 1;\nconst label = `${name} items`;\nconst path = "a/b";';
    expect(joinSplitStringLiterals(source)).toBe(source);
  });
});

describe("OSS-readiness: no configured private references", () => {
  it("has no configured private references in tracked text files", () => {
    const pattern = findConfiguredPattern();
    if (!pattern) {
      console.log("skipped: no pattern file");
      return;
    }

    let matcher: RegExp;
    try {
      matcher = new RegExp(pattern, "i");
    } catch {
      throw new Error("The configured private-reference pattern is not a valid regular expression.");
    }
    const offenders = findOffenders(matcher);
    if (offenders.length > 0) {
      throw new Error(
        [
          "Files mention configured private identifiers:",
          ...offenders.map((file) => `  ${file}`),
          "",
          "Move those references to the private team overlay or generalize the base repo.",
        ].join("\n"),
      );
    }
    expect(offenders).toEqual([]);
  });
});
