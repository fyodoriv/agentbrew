import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveStateHome } from "../utils.js";

export function deliveryDir(): string {
  return join(resolveStateHome(homedir(), process.env.XDG_STATE_HOME), "agentbrew", "telemetry");
}

export interface Fact {
  owner: string;
  mergedAt: string;
  ticket: boolean;
  lines: number;
  hours: number;
}

export interface Ledger {
  cursor: string;
  facts: Record<string, Fact>;
}

export function readLedger(path: string): Ledger {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { cursor: "", facts: {} };
}

type Change = { owner: string; summary: string } | { names: string[]; hash: string };

export function appendChange(change: Change): void {
  const row = { at: new Date().toISOString(), ...change };
  appendFileSync(join(deliveryDir(), "changes.jsonl"), `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

export function manualChange(repo: string, summary: string, ticket?: string): void {
  const owner = repo.split("/")[0].toLowerCase();
  const note = [repo, ticket, summary].filter(Boolean).join(" ");
  if (!owner || !summary.trim() || note.length > 240 || /\p{Cc}/u.test(note)) {
    throw new Error("Provide a repository and a short, single-line summary (240 characters total).");
  }
  mkdirSync(deliveryDir(), { recursive: true, mode: 0o700 });
  appendChange({ owner, summary: note });
}

function changes(dir: string): (Change & { at: string })[] {
  const path = join(dir, "changes.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

interface Week {
  prs: number;
  tickets: number;
  lines: number;
  hours: number;
  changes: string[];
}

function* facts(dir: string) {
  for (const file of existsSync(dir) ? readdirSync(dir) : []) {
    if (!file.startsWith("prs-") || !file.endsWith(".json")) continue;
    yield* Object.values(readLedger(join(dir, file)).facts);
  }
}

export function weeklyDelivery(owner?: string): string {
  const dir = deliveryDir();
  const weeks = new Map<string, Week>();
  function week(at: string): Week {
    const day = new Date(at);
    day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
    const monday = day.toISOString().slice(0, 10);
    const row = weeks.get(monday) ?? { prs: 0, tickets: 0, lines: 0, hours: 0, changes: [] };
    weeks.set(monday, row);
    return row;
  }
  const matches = (name: string) => !owner || name === owner.toLowerCase();
  for (const fact of facts(dir)) {
    if (!matches(fact.owner)) continue;
    const row = week(fact.mergedAt);
    row.prs++;
    row.tickets += Number(fact.ticket);
    row.lines += fact.lines;
    row.hours += fact.hours;
  }
  for (const event of changes(dir)) {
    if ("owner" in event && !matches(event.owner)) continue;
    const label = "summary" in event ? event.summary : event.names.join(", ");
    week(event.at).changes.push(`${event.at.slice(0, 10)} ${label}`);
  }
  const lines = ["Monday UTC | PRs | With ticket | Lines | Mean hours | Tooling changes"];
  for (const [date, row] of [...weeks].sort(([a], [b]) => a.localeCompare(b))) {
    const mean = row.prs ? (row.hours / row.prs).toFixed(2) : "-";
    lines.push([date, row.prs, row.tickets, row.lines, mean, row.changes.join(" / ")].join(" | "));
  }
  return lines.join("\n");
}
