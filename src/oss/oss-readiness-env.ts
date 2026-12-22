import { lstatSync, readFileSync, statSync } from "node:fs";

const KEYS = [
  "OSS_READINESS_INTERNAL_PATTERN",
  "OSS_READINESS_PRIVATE_EMAIL_PATTERN",
  "OSS_READINESS_PATTERN_VERSION",
  "OSS_READINESS_ALLOWED_ROOTS",
  "OSS_READINESS_REPO",
] as const;

type EnvKey = (typeof KEYS)[number];
type PatternKey = "OSS_READINESS_INTERNAL_PATTERN" | "OSS_READINESS_PRIVATE_EMAIL_PATTERN";
type PatternEnv = Partial<Record<EnvKey, string>>;

/** Match oss_readiness_parse_env_file in dotfiles/lib/oss-readiness.sh. */
function parseEnv(content: string, initial: PatternEnv): PatternEnv {
  const values = { ...initial };
  for (const line of content.split("\n")) {
    const assignment = /^[ \t]*(?:export[ \t]+)?([A-Z_]+)=(.*)$/.exec(line.trimEnd());
    if (!assignment) continue;
    const key = KEYS.find((candidate) => candidate === assignment[1]);
    if (!key) continue;
    const raw = assignment[2];
    let value = raw;
    if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
      value = raw.slice(1, -1);
    } else if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
      value = raw.slice(1, -1);
      const prefix = [`\${${key}:-}`, `\${${key}}`, `$${key}`].find((marker) => value.startsWith(marker));
      if (prefix) value = (values[key] ?? "") + value.slice(prefix.length);
    }
    values[key] = value;
  }
  return values;
}

/** Read the file as data. Only an absent file has no configuration to check. */
export function readOssReadinessEnv(file: string, initial: PatternEnv = {}): PatternEnv | undefined {
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })) return undefined;
    if (statSync(file).isFile()) return parseEnv(readFileSync(file, "utf8"), initial);
  } catch {
    // The underlying error can contain data from the file.
  }
  throw new Error(`Could not read the OSS readiness pattern file ${file}.`);
}

export function requireOssPattern(config: PatternEnv | undefined, key: PatternKey, file: string): string {
  const pattern = config?.[key];
  if (!pattern?.trim()) throw new Error(`The OSS readiness pattern file ${file} has no ${key}.`);
  return pattern;
}
