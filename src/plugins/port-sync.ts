import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import yaml from "js-yaml";
import schema from "./agentbrew-plugin.schema.json";
import { MANIFEST_FILE, parseManifest } from "./manifest.js";

const PAIRS_FILE = "port-sync.yaml";
type Pair = { plugin: string; base: string };

function readPairs(plugin: string): Pair[] {
  const path = {
    allOf: [schema.$defs.relPath, { type: "string", pattern: "^(?![A-Za-z]:)[^\\\\\\x00-\\x1f\\x7f]+$" }],
  };
  const validate = new Ajv2020().compile<{ port_sync: Pair[] }>({
    type: "object",
    required: ["port_sync"],
    additionalProperties: false,
    properties: {
      port_sync: {
        type: "array",
        uniqueItems: true,
        items: {
          type: "object",
          required: ["plugin", "base"],
          additionalProperties: false,
          properties: { plugin: path, base: path },
        },
      },
    },
  });
  const data = yaml.load(readCopy(plugin, PAIRS_FILE).toString("utf8"));
  if (!validate(data)) throw new Error("Invalid pair list");
  return data.port_sync;
}

// The pair schema rejects absolute paths and parent traversal. Refuse
// symlinks at every level so a pair cannot redirect a read outside its root.
function readCopy(root: string, path: string): Buffer {
  let file = root;
  for (const part of path.split("/")) {
    file = join(file, part);
    if (lstatSync(file).isSymbolicLink()) throw new Error("Symbolic link");
  }
  if (!lstatSync(file).isFile()) throw new Error("Expected a regular file");
  return readFileSync(file);
}

export function comparePorts(plugin: string, base: string): { differences: string[]; errors: string[] } {
  const differences: string[] = [];
  const errors: string[] = [];
  let pairs: Pair[];
  try {
    parseManifest(readCopy(plugin, MANIFEST_FILE).toString("utf8"));
  } catch {
    return { differences, errors: [`Cannot read or validate ${MANIFEST_FILE}.`] };
  }
  try {
    pairs = readPairs(plugin);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push("Cannot read or validate port-sync.yaml.");
    return { differences, errors };
  }
  for (const pair of pairs) {
    const label = `${pair.plugin} <> ${pair.base}`;
    try {
      if (!readCopy(plugin, pair.plugin).equals(readCopy(base, pair.base))) differences.push(label);
    } catch {
      errors.push(`Cannot compare ${label}. Both paths must be readable regular files without symlinks.`);
    }
  }
  return { differences, errors };
}
