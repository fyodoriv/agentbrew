import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contentHash, type Manifest } from "./manifest.js";
import { tryLockPluginDescriptor } from "./plugins/file-descriptor-lock.js";

/** Two real processes load the same manifest, change their copies, then save. */

const ROOT = join(import.meta.dirname, "..");
const ROUNDS = 20;
/** Two Node processes start with tsx, and a busy lock is waited for twice. */
const RACE_TIMEOUT_MS = 60_000;

/** One sync run. `load` reads the manifest; `save` applies the changes and saves it. */
const WORKER = `
import { createInterface } from "node:readline";
const { contentHash, loadManifest, saveManifest } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "src/manifest.ts")).href)});
let manifest;
process.stdout.write("ready\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { step, record = {}, remove = [], servers, set = {}, unset = [] } = JSON.parse(line);
  if (step === "load") manifest = loadManifest();
  else {
    for (const [path, content] of Object.entries(record)) manifest.hashes[path] = contentHash(content);
    for (const path of remove) delete manifest.hashes[path];
    if (servers) manifest.managedMcpServers = servers;
    Object.assign(manifest, set);
    for (const field of unset) delete manifest[field];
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
}, RACE_TIMEOUT_MS);

afterEach(() => {
  for (const run of runs) run.child.kill("SIGKILL");
  rmSync(home, { recursive: true, force: true });
});

describe("two syncs that overlap (#3061)", () => {
  it(
    "keeps the hashes of both runs in every round",
    async () => {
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
    },
    RACE_TIMEOUT_MS,
  );

  it(
    "keeps a removal and joins the server names",
    async () => {
      const [first, second] = runs;
      seed({ hashes: { "/removed": "old", "/kept": "old" }, managedMcpServers: ["gone", "stays"] });
      await Promise.all(runs.map((run) => run.send({ step: "load" })));

      await first.send({ step: "save", remove: ["/removed"], servers: ["stays", "from-first"] });
      await second.send({ step: "save", record: { "/added": "new" }, servers: ["gone", "stays", "from-second"] });

      const result = readStored();
      expect(Object.keys(result.hashes).sort()).toEqual(["/added", "/kept"]);
      expect(result.managedMcpServers?.sort()).toEqual(["from-first", "from-second", "stays"]);
    },
    RACE_TIMEOUT_MS,
  );

  it(
    "keeps the other run's additions when a run removes a whole map or list",
    async () => {
      const [first, second] = runs;
      const before = { claude: ["a"] };
      seed({
        hashes: {},
        managedHookIdsByAgent: before,
        managedHookKeysByAgent: before,
        mcpmBridgeAttemptedMissing: ["a"],
      });
      await Promise.all(runs.map((run) => run.send({ step: "load" })));
      const added = { claude: ["a"], cursor: ["b"] };
      const fields = ["managedHookIdsByAgent", "managedHookKeysByAgent", "mcpmBridgeAttemptedMissing"];

      await first.send({
        step: "save",
        set: { managedHookIdsByAgent: added, managedHookKeysByAgent: added, mcpmBridgeAttemptedMissing: ["a", "b"] },
      });
      await second.send({ step: "save", unset: fields });

      expect(readStored()).toEqual({
        hashes: {},
        managedHookIdsByAgent: { cursor: ["b"] },
        managedHookKeysByAgent: { cursor: ["b"] },
        mcpmBridgeAttemptedMissing: ["b"],
      });
    },
    RACE_TIMEOUT_MS,
  );

  it(
    "keeps a removed map entry removed when the other run removed the whole map",
    async () => {
      const [first, second] = runs;
      seed({ hashes: {}, managedHookIdsByAgent: { claude: ["a"] } });
      await Promise.all(runs.map((run) => run.send({ step: "load" })));

      await first.send({ step: "save", unset: ["managedHookIdsByAgent"] });
      await second.send({ step: "save", set: { managedHookIdsByAgent: { claude: ["a"], cursor: ["b"] } } });

      expect(readStored().managedHookIdsByAgent).toEqual({ cursor: ["b"] });
    },
    RACE_TIMEOUT_MS,
  );

  it(
    "writes nothing while another process keeps the lock",
    async () => {
      const [first] = runs;
      seed({ hashes: { "/kept": "old" } });
      await first.send({ step: "load" });
      const fd = openSync(`${stored()}.agentbrew.lock`, "a");
      try {
        expect(tryLockPluginDescriptor(fd)).toBe("locked");
        await first.send({ step: "save", record: { "/added": "new" } });
        expect(Object.keys(readStored().hashes)).toEqual(["/kept"]);
      } finally {
        closeSync(fd);
      }

      await first.send({ step: "save" });
      expect(Object.keys(readStored().hashes).sort()).toEqual(["/added", "/kept"]);
    },
    RACE_TIMEOUT_MS,
  );

  it(
    "keeps the hash that matches the file when both runs wrote it",
    async () => {
      const [first, second] = runs;
      const path = join(home, "deployed.md");
      seed({ hashes: { [path]: contentHash("old") } });
      await Promise.all(runs.map((run) => run.send({ step: "load" })));

      // The second run saves last, but the first run wrote the file last.
      writeFileSync(path, "from-first");
      await first.send({ step: "save", record: { [path]: "from-first" } });
      await second.send({ step: "save", record: { [path]: "from-second" } });

      expect(readStored().hashes[path]).toBe(contentHash("from-first"));
    },
    RACE_TIMEOUT_MS,
  );
});
