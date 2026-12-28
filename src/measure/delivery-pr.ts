import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { sync as writeAtomic } from "write-file-atomic";
import { deliveryDir, type Fact, readLedger } from "./delivery.js";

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

export function hasTicket(text: string): boolean {
  return /\b(?!UTF-(?:8|16|32)\b|SHA-(?:1|224|256|384|512)\b|ISO-\d+\b|RFC-\d+\b)[A-Z][A-Z0-9]+-[1-9]\d*\b/.test(text);
}

function ticketFound(host: string, pr: Pull): boolean {
  let page = pr.commits;
  while (true) {
    if (page.nodes.some(({ commit }) => hasTicket(commit.message))) return true;
    if (!page.pageInfo?.hasNextPage) return hasTicket(pr.title) || hasTicket(pr.headRefName);
    const more = `query($id:ID!, $after:String!) { node(id:$id) { ... on PullRequest {
      ${commits.replace("first:100", "first:100,after:$after")}
    } } }`;
    page = graphql<{ node: { commits: Commits } }>(host, more, page.pageInfo.endCursor, pr.id).node.commits;
  }
}

function fact(host: string, pr: Pull): Fact {
  return {
    owner: pr.repository.owner.login.toLowerCase(),
    mergedAt: pr.mergedAt,
    ticket: ticketFound(host, pr),
    lines: pr.additions + pr.deletions,
    hours: (Date.parse(pr.mergedAt) - Date.parse(pr.createdAt)) / 3600000,
  };
}

export function importDelivery(host = process.env.GH_HOST || "github.com"): number {
  let viewer = graphql<{ viewer: Viewer }>(host, query).viewer;
  const account = createHash("sha256").update(`${host.toLowerCase()}/${viewer.login}`).digest("hex");
  const path = join(deliveryDir(), `prs-${account}.json`);
  const ledger = readLedger(path);
  const newest = viewer.pullRequests.nodes[0]?.updatedAt;
  let count = 0;
  // Keep equal timestamps in the window. Node IDs make overlapping pages idempotent.
  while (true) {
    const { nodes, pageInfo } = viewer.pullRequests;
    for (const pr of nodes) {
      if (pr.updatedAt < ledger.cursor) break;
      if (!Object.hasOwn(ledger.facts, pr.id)) count++;
      ledger.facts[pr.id] = fact(host, pr);
    }
    if (!pageInfo.hasNextPage || !nodes.length || nodes[nodes.length - 1].updatedAt < ledger.cursor) break;
    viewer = graphql<{ viewer: Viewer }>(host, query, pageInfo.endCursor).viewer;
  }
  if (newest) ledger.cursor = newest;
  mkdirSync(deliveryDir(), { recursive: true, mode: 0o700 });
  writeAtomic(path, JSON.stringify(ledger), { mode: 0o600 });
  return count;
}
