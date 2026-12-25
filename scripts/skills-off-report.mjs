#!/usr/bin/env node
// Reads AgentsView history and says which skills to turn off, and whether
// anyone asked for a skill that is off (#2701). It changes nothing and prints
// no chat text. See docs/skill-directories.md "Turn a skill off".
//
//   node scripts/skills-off-report.mjs [--keep name,name]
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import yaml from "js-yaml";

const USE_DAYS = 28;
const REQUEST_DAYS = 14;
const GOAL_PERCENT = 40;
const PIVOT_REQUESTS = 2;
const PIVOT_MS = 7 * 86_400_000;

const { values } = parseArgs({ options: { keep: { type: "string", default: "" } } });
const home = homedir();
const skillsDir = join(home, ".claude", "skills");
const database = join(home, ".agentsview", "sessions.db");
const statePath = join(home, ".config", "agentbrew", "state.yaml");

function fail(message) {
  console.error(`skills-off-report: ${message}`);
  process.exit(2);
}

function query(sql) {
  const out = execFileSync("sqlite3", ["-readonly", "-json", "-cmd", ".timeout 20000", database, sql], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.trim() ? JSON.parse(out) : [];
}

const since = (days) => `strftime('%Y-%m-%dT%H:%M:%SZ','now','-${days} days')`;

/** Skills with any tool call in a session of the last 28 days. */
function usedSkills() {
  return query(
    `select distinct skill_name as name from tool_calls where skill_name is not null and session_id in
       (select id from sessions where started_at >= ${since(USE_DAYS)})`,
  ).map((row) => row.name);
}

/** Calls of the Skill tool in the last 14 days, used or refused. */
function skillCalls() {
  return query(
    `select m.timestamp as at, t.skill_name as name from tool_calls t join messages m on m.id = t.message_id
      where t.skill_name is not null and lower(t.tool_name) = 'skill' and m.timestamp >= ${since(REQUEST_DAYS)}`,
  );
}

/** The skill a person typed as a slash command, if the message is one. */
function slashName(content) {
  const text = content.trimStart();
  const tagged = /^<command-(?:name|message)>/.test(text) && text.match(/<command-name>\/([\w:.-]+)<\/command-name>/);
  const typed = tagged || text.match(/^\/([\w:.-]+)(?=\s|$)/);
  return typed ? typed[1] : null;
}

function typedCommands(days) {
  return query(
    `select timestamp as at, substr(content, 1, 400) as content from messages
      where role = 'user' and is_system = 0 and is_sidechain = 0 and timestamp >= ${since(days)}
        and (ltrim(content) like '/%' or ltrim(content) like '<command-%')`,
  ).flatMap((row) => {
    const name = slashName(row.content);
    return name ? [{ at: row.at, name }] : [];
  });
}

function offNames() {
  if (!existsSync(statePath)) return [];
  return Object.keys(yaml.load(readFileSync(statePath, "utf8"))?.skillsOff ?? {});
}

/** One entry for each request; a resumed chat repeats its old messages. */
function requestsFor(off) {
  const names = new Map(off.map((name) => [name.toLowerCase(), name]));
  const found = new Map();
  const add = (kind, { at, name }) => {
    const skill = names.get(name.toLowerCase());
    if (skill) found.set(`${at} ${skill} ${kind}`, { at, skill, kind });
  };
  for (const call of skillCalls()) add("Skill call", call);
  for (const command of typedCommands(REQUEST_DAYS)) add("typed command", command);
  return [...found.values()].sort((a, b) => a.at.localeCompare(b.at));
}

const hasPivot = (requests) =>
  requests.some(
    (request, index) =>
      index >= PIVOT_REQUESTS - 1 &&
      Date.parse(request.at) - Date.parse(requests[index - PIVOT_REQUESTS + 1].at) <= PIVOT_MS,
  );

if (!existsSync(skillsDir)) fail(`no skills folder at ${skillsDir}`);
if (!existsSync(database)) fail(`no AgentsView history at ${database}`);

// An empty history would mark every skill as unused.
const [{ sessions, latest }] = query(
  `select count(*) as sessions, max(started_at) as latest from sessions where started_at >= ${since(USE_DAYS)}`,
);
if (sessions === 0) fail(`no session in the last ${USE_DAYS} days; sync AgentsView first`);

const menu = readdirSync(skillsDir)
  .filter((name) => !name.startsWith("."))
  .sort();
const used = new Set(usedSkills());
const unused = menu.filter((name) => !used.has(name));
const percent = menu.length ? Math.round((100 * unused.length) / menu.length) : 0;
const off = offNames();
const requests = requestsFor(off);

console.log(`History: ${sessions} sessions in ${USE_DAYS} days, the last one started ${latest}.`);
console.log(`Menu: ${menu.length} skills. No use in ${USE_DAYS} days: ${unused.length} (${percent}%).`);
console.log(`Goal: ${GOAL_PERCENT}% or less: ${percent <= GOAL_PERCENT ? "met" : "not met"}.`);
console.log(`\nSkills that are off: ${off.length}. Requests for them in ${REQUEST_DAYS} days: ${requests.length}.`);
for (const { at, skill, kind } of requests) console.log(`  ${at.slice(0, 10)}  ${skill}  (${kind})`);
if (hasPivot(requests))
  console.log(`Pivot: ${PIVOT_REQUESTS} or more requests in one week. Turn those groups on again.`);

// A typed command records no tool call, so it also keeps a skill out of the draft.
const spared = new Set([...values.keep.split(","), ...typedCommands(USE_DAYS).map((command) => command.name)]);
const draft = unused.filter((name) => !spared.has(name));
console.log(`\nDraft for skillsOff: (${draft.length}). Delete the lines for skills that guard rare but serious work.`);
if (draft.length > 0) console.log("skillsOff:");
for (const name of draft) console.log(`  ${name}: no use in ${USE_DAYS} days`);
