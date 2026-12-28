import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pending, refreshRoot } from "./refresh-admission.js";

export function skillDigest(root: string): string {
  const hash = createHash("sha256");
  function visit(path: string): void {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      const names = readdirSync(path).sort();
      hash.update(JSON.stringify(names));
      for (const name of names) visit(join(path, name));
    } else {
      if (!stat.isFile() || stat.nlink !== 1) throw new Error();
      hash.update(JSON.stringify([stat.mode, stat.size])).update(readFileSync(path));
    }
  }
  if (!lstatSync(root).isDirectory()) throw new Error();
  visit(root);
  return hash.digest("hex");
}

export interface Publication {
  name: string;
  owner: string;
  before: string;
  after: string;
  revision: string;
}

export function receipt(name: string): string {
  return join(refreshRoot, `refresh-${name}.json`);
}

// Neither platform permits an ordinary rename over a populated directory.
// Exchange both names in one syscall. Never fall back to delete then copy.
const exchange = `
import ctypes, os, sys
lib = ctypes.CDLL(None)
a, b = map(os.fsencode, sys.argv[1:])
if sys.platform == "darwin":
    rc = lib.renamex_np(a, b, 2)
else:
    rc = lib.renameat2(-100, a, -100, b, 2)
sys.exit(rc != 0)
`;

export function preparePublication(tree: string, record: Publication): void {
  const staging = mkdtempSync(join(refreshRoot, "refresh-stage-"));
  try {
    const copy = join(staging, "copy");
    cpSync(tree, copy, { recursive: true });
    if (skillDigest(copy) !== record.after) throw new Error();
    writeFileSync(join(staging, "record.json"), JSON.stringify(record), { flag: "wx", mode: 0o600 });
    renameSync(staging, pending);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

export function finishPublication(target: string, name: string, owner: string, recover: boolean, fd: number): string {
  const stat = lstatSync(pending);
  const journal = join(pending, "record.json");
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || !lstatSync(journal).isFile())
    throw new Error();
  const record: Publication = JSON.parse(readFileSync(journal, "utf8"));
  if (
    record.name !== name ||
    record.owner !== owner ||
    !/^[a-f0-9]{40}$/.test(record.revision) ||
    record.before === record.after
  )
    throw new Error();
  const copy = join(pending, "copy");
  const current = skillDigest(target);
  const staged = skillDigest(copy);
  if (current === record.before && staged === record.after) {
    if (!recover) {
      execFileSync("/usr/bin/python3", ["-I", "-S", "-c", exchange, target, copy], {
        stdio: ["ignore", "ignore", "pipe", fd],
        timeout: 5000,
      });
    } else {
      archive();
      return `Recovered prior copy. Retry install ${name} --refresh.`;
    }
  }
  if (skillDigest(target) !== record.after || skillDigest(copy) !== record.before) throw new Error();
  const temp = join(pending, randomUUID());
  writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
  renameSync(temp, receipt(name));
  archive();
  return recover ? "Recovered updated copy." : "1 updated, 0 unrelated skills changed.";
}

// Keep both sides available for inspection even after a late owner edit.
function archive(): void {
  renameSync(pending, join(refreshRoot, `refresh-backup-${randomUUID()}`));
}
