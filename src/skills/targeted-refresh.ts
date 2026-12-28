import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import type { AgentBrewState } from "../types.js";
import {
  acquireRefreshLock,
  busy,
  hasPending,
  interrupted,
  RefreshRefusal,
  refreshRoot,
} from "./refresh-admission.js";
import { finishPublication, preparePublication, skillDigest } from "./refresh-publication.js";
import { canonicalSkill, fullRevision, withRefreshSource } from "./refresh-source.js";

const staging = join(refreshRoot, "installed-skills");
const uncertain = "Check the installed copy and resolve missing or ambiguous skill ownership.";
const unavailable = "Check Git connectivity, source edits and the recorded revision, then retry.";
const edited =
  "Installed skill differs from its recorded version. Back up edits and restore the original before retrying.";

function inspect(name: string) {
  const file = join(refreshRoot, "state.yaml");
  if (!lstatSync(file).isFile() || !lstatSync(staging).isDirectory()) throw new Error();
  const data = readFileSync(file, "utf8");
  const state = yaml.load(data) as AgentBrewState;
  const matches = (value: string) => canonicalSkill(value) === canonicalSkill(name);
  const sources = state.sources ?? [];
  const claims = sources.flatMap((source) =>
    source.skillsInstalled.filter(matches).map((skill) => ({ source, skill })),
  );
  const source = claims[0]?.source;
  const paths = readdirSync(staging).filter(matches);
  if (
    state.schemaVersion !== 1 ||
    claims.length !== 1 ||
    claims[0].skill !== name ||
    paths.length !== 1 ||
    paths[0] !== name ||
    !source?.commitSha ||
    !fullRevision.test(source.commitSha) ||
    source.skippedCheckoutId ||
    sources.filter((other) => other.url === source.url).length !== 1
  )
    throw new Error();
  const owner = createHash("sha256")
    .update(JSON.stringify([source.type, source.url]))
    .digest("hex");
  return { source, owner, root: realpathSync(refreshRoot), data };
}

export function targetedRefresh(name: string, recover: boolean): void {
  const target = join(staging, name);
  let message = uncertain;
  try {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) throw new Error();
    if (hasPending() !== recover) {
      message = recover ? "No interrupted refresh. Check the skill name and retry with --refresh." : interrupted;
      throw new Error();
    }
    const start = inspect(name);
    if (lstatSync(target).isSymbolicLink()) {
      message = "Installed skill is a symbolic link. Restore a managed directory and retry.";
      throw new Error();
    }
    message = edited;
    const installed = skillDigest(target);
    function publish(candidate?: { tree: string; revision: string; verified: boolean }): string {
      message = busy;
      const release = acquireRefreshLock();
      try {
        message = uncertain;
        const fresh = inspect(name);
        if (fresh.data !== start.data || fresh.root !== start.root || recover !== hasPending()) throw new Error();
        if (candidate) {
          message = edited;
          const { tree, revision, verified } = candidate;
          if (!verified) throw new Error();
          const before = skillDigest(target);
          const after = skillDigest(tree);
          if (before !== installed) throw new Error();
          if (before === after) return "Skill unchanged.";
          message = "Check staging permissions and retry.";
          preparePublication(tree, { name, owner: fresh.owner, before, after, revision });
        }
        message = interrupted;
        return finishPublication(target, name, fresh.owner, recover);
      } finally {
        release();
      }
    }
    message = unavailable;
    console.log(recover ? publish() : withRefreshSource(start.source, name, installed, publish));
  } catch (error) {
    process.exitCode = 1;
    console.error(error instanceof RefreshRefusal ? error.message : message);
  }
}
