import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError } from "./errors.js";
import { readJsonFileStrict, throwUnparsableFiles } from "./json-strict-read.js";

describe("readJsonFileStrict", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "json-strict-read-"));
    file = join(dir, "settings.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads a missing or blank file as an empty object", () => {
    expect(readJsonFileStrict(file, { allowComments: false })).toEqual({});
    writeFileSync(file, "  \n");
    expect(readJsonFileStrict(file, { allowComments: false })).toEqual({});
  });

  it("parses valid JSON", () => {
    writeFileSync(file, '{"env":{"A":"1"}}');
    expect(readJsonFileStrict(file, { allowComments: false })).toEqual({ env: { A: "1" } });
  });

  it("throws a ConfigError with the file and position on a trailing comma, without quoting the text", () => {
    writeFileSync(file, '{\n  "env": {"TOKEN": "s3cret"},\n}');
    let error: unknown;
    try {
      readJsonFileStrict(file, { allowComments: true });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).filePath).toBe(file);
    expect((error as Error).message).toMatch(/not valid JSON \(\w+ at line 3, column 1\)/u);
    expect((error as Error).message).not.toContain("s3cret");
  });

  it("accepts comments only when asked to", () => {
    writeFileSync(file, '// note\n{"a": 1}');
    expect(readJsonFileStrict(file, { allowComments: true })).toEqual({ a: 1 });
    expect(() => readJsonFileStrict(file, { allowComments: false })).toThrow(ConfigError);
  });
});

describe("throwUnparsableFiles", () => {
  it("does nothing for no errors and names every file otherwise", () => {
    expect(() => throwUnparsableFiles([])).not.toThrow();
    const one = new ConfigError("/a.json", "not valid JSON");
    expect(() => throwUnparsableFiles([one])).toThrow(one);
    expect(() => throwUnparsableFiles([one, new ConfigError("/b.json", "not valid JSON")])).toThrow(
      "/a.json: not valid JSON; /b.json: not valid JSON",
    );
  });
});
