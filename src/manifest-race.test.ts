import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contentHash, type Manifest } from "./manifest.js";

/** Two real processes load the same manifest, change their copies, then save. */

const ROOT = join(import.meta.dirname, "..");
const ROUNDS = 20;

/** One sync run. `load` reads the manifest; `save` applies the changes and saves it. */
const WORKER = `
import { createInterface } from "node:readline";
const { contentHash, loadManifest, saveManifest } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "src/manifest.ts")).href)});
let manifest;
process.stdout.write("ready\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { step, record = {}, remove = [], servers } = JSON.parse(line);
  if (step === "load") manifest = loadManifest();
  else {
    for (const [path, content] of Object.entries(record)) manifest.hashes[path] = contentHash(content);
    for (const path of remove) delete manifest.hashes[path];
    if (servers) manifest.managedMcpServers = servers;
    saveManifest(manifest);
  }
  process.stdout.write("done\\n");
}
`;

interface Run {
  child: ChildProcess;
  send: (message: object) => Promise<void>;
  ready: Promise<void>;
}

let home: string;
let runs: Run[];

function startRun(): Run {
  const child = spawn(process.execPath, ["--import", "tsx", join(home, "run.mjs")], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "inherit"],
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, AGENTBREW_EVENTS: "0" },
  });
  const waiting: (() => void)[] = [];
  createInterface({ input: child.stdout as NodeJS.ReadableStream }).on("line", () => waiting.shift()?.());
  const answer = () => new Promise<void>((resolve) => waiting.push(resolve));
  const ready = answer();
  const send = (message: object) => {
    const done = answer();
    child.stdin?.write(`${JSON.stringify(message)}\n`);
    return done;
  };
  return { child, send, ready };
}

const stored = () => join(home, ".config", "agentbrew", "manifest.json");
const readStored = () => JSON.parse(readFileSync(stored(), "utf-8")) as Manifest;

function seed(manifest: Manifest): void {
  mkdirSync(join(home, ".config", "agentbrew"), { recursive: true });
  writeFileSync(stored(), JSON.stringify(manifest));
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "manifest-race-"));
  writeFileSync(join(home, "run.mjs"), WORKER);
  runs = [startRun(), startRun()];
  await Promise.all(runs.map((run) => run.ready));
}, 60_000);

afterEach(() => {
  for (const run of runs) run.child.kill("SIGKILL");
  rmSync(home, { recursive: true, force: true });
});

describe("two syncs that overlap (#3061)", () => {
  it("keeps the hashes of both runs in every round", async () => {
    const [first, second] = runs;
    const expected: string[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      await Promise.all(runs.map((run) => run.send({ step: "load" })));
      const paths = [`/synthetic/first-${round}`, `/synthetic/second-${round}`];
      expected.push(...paths);
      await Promise.all([
        first.send({ step: "save", record: { [paths[0]]: "one" } }),
        second.send({ step: "save", record: { [paths[1]]: "two" } }),
      ]);
    }
    expect(Object.keys(readStored().hashes).sort()).toEqual(expected.sort());
  }, 60_000);

  it("keeps a removal and joins the server names", async () => {
    const [first, second] = runs;
    seed({ hashes: { "/removed": "old", "/kept": "old" }, managedMcpServers: ["gone", "stays"] });
    await Promise.all(runs.map((run) => run.send({ step: "load" })));

    await first.send({ step: "save", remove: ["/removed"], servers: ["stays", "from-first"] });
    await second.send({ step: "save", record: { "/added": "new" }, servers: ["gone", "stays", "from-second"] });

    const result = readStored();
    expect(Object.keys(result.hashes).sort()).toEqual(["/added", "/kept"]);
    expect(result.managedMcpServers?.sort()).toEqual(["from-first", "from-second", "stays"]);
  }, 60_000);

  it("keeps the hash that matches the file when both runs wrote it", async () => {
    const [first, second] = runs;
    const path = join(home, "deployed.md");
    seed({ hashes: { [path]: contentHash("old") } });
    await Promise.all(runs.map((run) => run.send({ step: "load" })));

    // The second run saves last, but the first run wrote the file last.
    writeFileSync(path, "from-first");
    await first.send({ step: "save", record: { [path]: "from-first" } });
    await second.send({ step: "save", record: { [path]: "from-second" } });

    expect(readStored().hashes[path]).toBe(contentHash("from-first"));
  }, 60_000);
});
