import { readFileSync } from "node:fs";

const unescapeXml = (value: string): string =>
  value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");

/**
 * Parse the plist XML that agentbrew writes, as `plutil -convert json` would,
 * so that launchd job logic runs in tests on any platform. It knows dict,
 * array, key, string, integer and booleans only.
 */
export function parsePlistXml(xml: string): unknown {
  const body = xml.replace(/<\?xml[^>]*>|<!DOCTYPE[^>]*>|<\/?plist[^>]*>/g, "");
  const tokens = (body.match(/<[^>]+>|[^<]+/g) ?? []).filter((token) => token.trim());
  let at = 0;
  const text = (): string => {
    const value = tokens[at]?.startsWith("</") ? "" : (tokens[at++] ?? "");
    at++; // the closing tag
    return unescapeXml(value);
  };
  const list = (): unknown[] => {
    const items: unknown[] = [];
    while (tokens[at] !== "</array>") items.push(value());
    at++;
    return items;
  };
  const dict = (): Record<string, unknown> => {
    const entries: [string, unknown][] = [];
    while (tokens[at] !== "</dict>") {
      at++; // <key>
      const key = text();
      entries.push([key, value()]);
    }
    at++;
    return Object.fromEntries(entries);
  };
  const readers: Record<string, () => unknown> = {
    "<true/>": () => true,
    "<false/>": () => false,
    "<string>": text,
    "<integer>": () => Number(text()),
    "<array>": list,
    "<dict>": dict,
  };
  function value(): unknown {
    const tag = tokens[at++] ?? "";
    const read = readers[tag];
    if (!read) throw new Error(`unsupported plist tag: ${tag}`);
    return read();
  }
  return value();
}

/** Stand in for `spawnProbe("/usr/bin/plutil", ...)`: the last argument is the plist path. */
export function fakePlutil(args: string[]): { status: number; stdout: string } {
  try {
    return { status: 0, stdout: JSON.stringify(parsePlistXml(readFileSync(args.at(-1) ?? "", "utf-8"))) };
  } catch {
    return { status: 1, stdout: "" };
  }
}
