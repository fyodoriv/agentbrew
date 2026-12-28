import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sync as writeAtomic } from "write-file-atomic";
import { resolveTaskBackend } from "../core/task-backend.js";
import { deliveryDir, type Fact, type Ledger, readLedger } from "./delivery.js";

interface Page {
  pageInfo: { hasNextPage: boolean; endCursor: string };
}
interface Commits extends Page {
  nodes: { commit: { message: string } }[];
}
interface Pull {
  id: string;
  createdAt: string;
  mergedAt: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  repository: { owner: { login: string } };
  title: string;
  headRefName: string;
  commits: Commits;
}
interface Viewer {
  login: string;
  pullRequests: Page & { nodes: Pull[] };
}

const commits = "commits(first:100) { nodes { commit { message } } pageInfo { hasNextPage endCursor } }";
const query = `query($after:String) {
  viewer { login pullRequests(first:50, states:[MERGED], orderBy:{field:UPDATED_AT,direction:DESC}, after:$after) {
    nodes { id createdAt mergedAt updatedAt additions deletions repository { owner { login } }
      title headRefName ${commits} }
    pageInfo { hasNextPage endCursor }
  } }
}`;

function graphql<T>(host: string, document: string, after?: string, id?: string): T {
  const args = ["api", "graphql", "--hostname", host, "-f", `query=${document}`];
  if (after) args.push("-f", `after=${after}`);
  if (id) args.push("-f", `id=${id}`);
  try {
    const result = JSON.parse(
      execFileSync("gh", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60000,
        maxBuffer: 32 * 1024 * 1024,
      }),
    );
    if (!result.errors && result.data) return result.data;
  } catch {
    // gh errors can include private response data.
  }
  throw new Error("PR import failed. Check gh authentication and host.");
}

export function hasTicket(text: string, prefixes: readonly string[] = []): boolean {
  for (const [key, prefix] of text.matchAll(/\b([A-Z][A-Z0-9_]+)-[1-9]\d*\b/g)) {
    if (prefixes.length) {
      if (prefixes.includes(prefix)) return true;
    } else if (!/^(UTF-(8|16|32)|SHA-(1|224|256|384|512)|AES-(128|192|256)|(ISO|RFC)-\d+)$/.test(key)) return true;
  }
  return false;
}

function ticketFound(host: string, pr: Pull, prefixes: string[]): boolean {
  let page = pr.commits;
  while (true) {
    if (page.nodes.some(({ commit }) => hasTicket(commit.message, prefixes))) return true;
    if (!page.pageInfo?.hasNextPage) return hasTicket(pr.title, prefixes) || hasTicket(pr.headRefName, prefixes);
    const more = `query($id:ID!, $after:String!) { node(id:$id) { ... on PullRequest {
      ${commits.replace("first:100", "first:100,after:$after")}
    } } }`;
    page = graphql<{ node: { commits: Commits } }>(host, more, page.pageInfo.endCursor, pr.id).node.commits;
  }
}

function fact(host: string, pr: Pull, prefixes: string[]): Fact {
  return {
    owner: pr.repository.owner.login.toLowerCase(),
    mergedAt: pr.mergedAt,
    ticket: ticketFound(host, pr, prefixes),
    lines: pr.additions + pr.deletions,
    hours: (Date.parse(pr.mergedAt) - Date.parse(pr.createdAt)) / 3600000,
  };
}

function declaredPrefixes(): string[] {
  const project = resolveTaskBackend(process.cwd()).jira_project;
  return project ? [project] : [];
}

function save(path: string, value: unknown) {
  mkdirSync(deliveryDir(), { recursive: true, mode: 0o700 });
  writeAtomic(path, JSON.stringify(value), { mode: 0o600 });
}

interface Progress {
  ledger: Ledger;
  after?: string;
  newest: string;
}

export function importDelivery(host = process.env.GH_HOST || "github.com", prefixes = declaredPrefixes()): number {
  const importedAt = new Date().toISOString();
  const viewer = graphql<{ viewer: Viewer }>(host, query).viewer;
  const account = createHash("sha256").update(`${host.toLowerCase()}/${viewer.login}`).digest("hex");
  const path = join(deliveryDir(), `prs-${account}.json`);
  const pending = `${path}.pending`;
  const policy = createHash("sha256")
    .update(JSON.stringify([...prefixes].sort()))
    .digest("hex");
  const saved = readLedger(path);
  const resume: Progress | undefined =
    !existsSync(path) && existsSync(pending) ? JSON.parse(readFileSync(pending, "utf8")) : undefined;
  const progress: Progress =
    resume?.ledger.policy === policy
      ? resume
      : {
          ledger: {
            cursor: saved.policy === policy ? saved.cursor : "",
            // Keep the previous IDs intact while this import writes its own facts.
            facts: saved.policy === policy ? { ...saved.facts } : {},
            policy,
            importedAt,
          },
          newest: viewer.pullRequests.nodes[0]?.updatedAt ?? "",
        };
  try {
    importPages(host, viewer, prefixes, progress);
  } catch (error) {
    if (!existsSync(path) && progress.after) save(pending, progress);
    throw error;
  }
  progress.ledger.cursor = progress.newest;
  save(path, progress.ledger);
  rmSync(pending, { force: true });
  return Object.keys(progress.ledger.facts).filter((id) => !Object.hasOwn(saved.facts, id)).length;
}

function importPages(host: string, first: Viewer, prefixes: string[], progress: Progress): void {
  const { ledger } = progress;
  // Keep equal timestamps in the window. Node IDs make overlapping pages idempotent.
  while (true) {
    const viewer = progress.after ? graphql<{ viewer: Viewer }>(host, query, progress.after).viewer : first;
    if (viewer.login !== first.login) throw new Error("GitHub account changed during import.");
    const { nodes, pageInfo } = viewer.pullRequests;
    for (const pr of nodes) {
      if (pr.updatedAt < ledger.cursor) break;
      ledger.facts[pr.id] = fact(host, pr, prefixes);
    }
    if (!pageInfo.hasNextPage || !nodes.length || nodes[nodes.length - 1].updatedAt < ledger.cursor) break;
    progress.after = pageInfo.endCursor;
  }
}
