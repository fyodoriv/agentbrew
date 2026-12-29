import { isDeepStrictEqual } from "node:util";
import yaml from "js-yaml";

/** Accept a source edit only when parsing it produces exactly the intended document. */
export function matchesYaml(text: string, expected: unknown): boolean {
  return isDeepStrictEqual(yaml.load(text) ?? {}, expected);
}
