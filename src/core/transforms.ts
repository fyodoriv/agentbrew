// Pattern: Strategy (Gamma et al. 1994, Design Patterns). See VISION.md "Pattern conformance index".
import yaml from "js-yaml";
import type { CommandTransform } from "../types.js";

function splitCommandFrontmatter(content: string): { yamlSource?: string; body: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  return match ? { yamlSource: match[1], body: content.slice(match[0].length) } : { body: content };
}

function loadCommandFields(source: string): Record<string, unknown> | undefined {
  return yaml.load(source) as Record<string, unknown> | undefined;
}

function geminiDescription(source: string | undefined): string {
  if (source === undefined) return "";
  try {
    const value = loadCommandFields(source)?.description;
    if (typeof value === "string") return value;
  } catch (error) {
    if (!(error instanceof yaml.YAMLException)) throw error;
  }
  // Gemini has accepted descriptions from command files with invalid YAML.
  return (source.match(/^description:[ \t]*(.*)$/m)?.[1]?.trim() ?? "").replace(/^(["'])(.*)\1$/, "$2");
}

function toGeminiFormat(content: string): string {
  const command = splitCommandFrontmatter(content);
  const description = geminiDescription(command.yamlSource);
  let body = command.body.replace(/\r\n/g, "\n").trim();

  // Strip markdown headings (Gemini prompt is plain text inside TOML)
  body = body.replace(/^#{1,6}\s+/gm, "");
  // Strip HTML comments including turbo annotations
  body = body.replace(/<!--[\s\S]*?-->/g, "");
  // Strip fenced code block markers but keep the content
  body = body.replace(/^```\w*\n?/gm, "");
  // Collapse triple+ newlines to double
  body = body.replace(/\n{3,}/g, "\n\n");

  // Escape body for embedding in a TOML multi-line basic string (`"""..."""`).
  // The TOML 1.0 spec treats `\` as an escape character inside basic strings,
  // so an unescaped `\path\to\file` becomes invalid (`\p`, `\f` are not valid
  // escape sequences) and the parser rejects the whole file. Symmetrically,
  // a literal `"""` inside the body would prematurely close the multi-line
  // string. Both must be escaped BEFORE embedding. Discovered by the TOML
  // round-trip test in transforms.test.ts (gemini-cli-commandtransform-test).
  const escapeBodyForToml = (s: string): string => s.replace(/\\/g, "\\\\").replace(/"""/g, '\\"\\"\\"');

  const escapedBody = escapeBodyForToml(body.trim());
  return `description = ${JSON.stringify(description)}\n\nprompt = """\n${escapedBody}\n"""\n`;
}

function toCodexFormat(content: string): string {
  const { yamlSource, body } = splitCommandFrontmatter(content);
  if (yamlSource === undefined) return content;
  const fields = loadCommandFields(yamlSource);
  const metadata: Record<string, string> = {};
  for (const key of ["description", "argument-hint"]) {
    if (typeof fields?.[key] === "string") metadata[key] = fields[key];
  }
  return Object.keys(metadata).length > 0 ? `---\n${yaml.dump(metadata)}---\n${body}` : body;
}

const TRANSFORM_MAP: Record<string, CommandTransform> = {
  gemini: toGeminiFormat,
  codex: toCodexFormat,
};

export function resolveTransform(key: string | undefined): CommandTransform | undefined {
  if (!key) return undefined;
  return TRANSFORM_MAP[key];
}
