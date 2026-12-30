#!/usr/bin/env node
// Principal-engineer judge panel for a UI page (see references/design-judges.md).
//
//   node judge.mjs lenses                         list the ten lenses
//   node judge.mjs prompt --lens hierarchy --shots <dir> [--context f] [--decisions f]
//                                                 print one blind judge's prompt
//   node judge.mjs score <dir> [--json] [--target 8]
//                                                 score every <dir>/*.txt judge reply by the rubric
//   node judge.mjs stop <mean> <mean> ...          the round after which judging-protocol.md stops
//   node judge.mjs conflicts <dir> [--decisions f] [--json]
//                                                 list fixes that ask opposite things in one round
//                                                 or reverse the ledger; exit 1 when any exist
//
// Judges list issues; this script turns issues into scores, so a score moves when an issue
// closes (free 0-10 scores from LLM judges stall near 6 and flip between rounds).
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const LENSES = {
  hierarchy: "visual hierarchy and layout: what the eye reads first, grouping, balance, empty space",
  interaction: "interaction design: affordances, feedback, undo, consistent action order, error states",
  a11y: "accessibility: contrast 4.5:1 text and 3:1 controls, 44 px targets, labels, focus, both themes",
  mobile: "phone layout: thumb reach, first screen, overflow, sticky bars, one-hand use",
  system: "design system: one type scale, spacing scale, button and chip variants, one icon set",
  copy: "copy and microcopy: plain words, labels that say what happens, numbers people can use",
  cognitive: "cognitive load: one next action, choices per screen, scanning, memory burden",
  polish: "craft and polish: alignment, crop, rough edges, placeholder content, dark mode parity",
  product: "product fit: does the page move the user's real goal forward, trust, missing outcome",
  overall: "overall ship readiness at a top product company",
};

// Rubric (UICrit-style: the score follows from the critique, not from a free guess).
export const WEIGHT = { blocker: 2.5, major: 1.0, minor: 0.3 };
const BLOCKER_CAP = 6;

// exact paths, so a judge does not spend round trips on ls, cat or diff to find them
export function shotList(dir) {
  let names = [];
  try {
    names = readdirSync(dir)
      .filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
      .sort();
  } catch {
    return `- every screenshot in ${dir} (phone and desktop, light and dark)`;
  }
  return names.map((f) => `- ${join(dir, f)}`).join("\n");
}

export function prompt({ lens, shots, context = "", decisions = "" }) {
  const what = LENSES[lens] ?? lens;
  return [
    "You are a principal UI engineer (15+ years, shipped consumer apps at scale). You did not build this page.",
    `Read each of these screenshots once with the Read tool, and no other file:\n${shotList(shots)}`,
    context ? `Product context:\n${context}` : "",
    decisions ? `Settled decisions (the owner chose these; do not report them as issues):\n${decisions}` : "",
    `Your lens: ${what}. Report only what your lens covers.`,
    "List the issues a principal would flag in review. Severity:",
    "- blocker: broken, unusable, unreadable, or inaccessible in a screenshot; a ship-stopper.",
    "- major: clearly slows or confuses the main task, or breaks the page's own system on every screen.",
    "- minor: polish a careful reviewer would mention but would ship with.",
    "Do not report taste (a color you would pick differently), anything you cannot see in a screenshot,",
    "or a guess about code. Do not invent issues to fill a quota: a good page has few.",
    "Reply ONLY with lines in this exact form, at most 8, most severe first, or the single line NONE:",
    "ISSUE: <blocker|major|minor> | <screenshot file> | <element> | <problem> | <fix>",
    "Start each fix with one direction verb: add, remove, show, hide, increase, reduce, enlarge,",
    "shrink, darken, lighten, emphasize, quiet, move, or change. Do not ask to reverse a settled",
    "decision unless it causes a blocker you can see; then name the decision and the screenshot.",
    "Do not ask for what a settled decision already requires. If a screenshot shows it is not met, report",
    "a bug: start the problem with 'not as decided:' and quote the decision; the fix restores it.",
    "Give one fix per issue, never 'X, or Y': pick the one you would ship.",
  ]
    .filter(Boolean)
    .join("\n");
}

export function parse(text) {
  const issues = [];
  for (const line of String(text).split("\n")) {
    const m = line.match(/^\s*[-*]?\s*ISSUE:\s*(blocker|major|minor)\s*\|(.*)$/i);
    if (!m) continue;
    const [shot = "", element = "", problem = "", fix = ""] = m[2].split("|").map((x) => x.trim());
    issues.push({ severity: m[1].toLowerCase(), shot, element, problem, fix });
  }
  return issues;
}

export function scoreOf(issues) {
  const raw = 10 - issues.reduce((s, i) => s + WEIGHT[i.severity], 0);
  const capped = issues.some((i) => i.severity === "blocker") ? Math.min(raw, BLOCKER_CAP) : raw;
  return Math.max(0, Math.round(capped * 10) / 10);
}

const words = (s) =>
  new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9а-я ]/gi, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2),
  );
const overlap = (a, b) => {
  const inter = [...a].filter((w) => b.has(w)).length;
  return inter / Math.max(1, Math.min(a.size, b.size));
};

/** Issues two or more judges name (by shared words in element and problem), worst first. */
export function consensus(byJudge) {
  const all = byJudge.flatMap(({ judge, issues }) =>
    issues.map((i) => ({ ...i, judge, w: words(`${i.element} ${i.problem}`) })),
  );
  const groups = [];
  for (const i of all) {
    const g = groups.find((x) => overlap(x.w, i.w) >= 0.5);
    if (g) {
      g.items.push(i);
      for (const w of i.w) g.w.add(w);
    } else groups.push({ w: new Set(i.w), items: [i] });
  }
  return groups
    .map((g) => ({
      judges: new Set(g.items.map((i) => i.judge)).size,
      weight: g.items.reduce((s, i) => s + WEIGHT[i.severity], 0),
      element: g.items[0].element,
      problem: g.items[0].problem,
      fixes: [...new Set(g.items.map((i) => i.fix))].slice(0, 3),
    }))
    .filter((g) => g.judges >= 2)
    .sort((a, b) => b.weight - a.weight);
}

// Opposite directions: a fix and its reverse on one element cannot both be built.
const OPPOSITE = [
  ["add", "remove"],
  ["show", "hide"],
  ["increase", "reduce"],
  ["enlarge", "shrink"],
  ["darken", "lighten"],
  ["emphasize", "quiet"],
];
const SYNONYM = {
  drop: "remove",
  delete: "remove",
  removed: "remove",
  restore: "add",
  reintroduce: "add",
  added: "add",
  reveal: "show",
  shown: "show",
  collapse: "hide",
  hidden: "hide",
  raise: "increase",
  heavier: "increase",
  lower: "reduce",
  soften: "quiet",
  mute: "quiet",
  quieter: "quiet",
  louder: "emphasize",
  bolder: "emphasize",
  stronger: "emphasize",
  bigger: "enlarge",
  larger: "enlarge",
  widen: "enlarge",
  smaller: "shrink",
  narrow: "shrink",
};
const opposite = (d) => OPPOSITE.find((p) => p.includes(d))?.find((x) => x !== d);

const verb = (w) => {
  for (const x of [w, w.replace(/ed$/, ""), w.replace(/d$/, ""), { hid: "hide", shrank: "shrink" }[w] ?? ""]) {
    const d = SYNONYM[x] ?? x;
    if (opposite(d)) return d;
  }
  return "";
};

/** The direction a fix asks for: its first word as a direction verb, or "" (move, change, other). */
export function direction(text) {
  return verb(
    String(text)
      .toLowerCase()
      .match(/[a-z]+/)?.[0] ?? "",
  );
}

/** A ledger line "R21: removed the X (3 of 3)" or "R24: asked and declined: darken the X". */
export function ledgerEntry(line) {
  const body = String(line)
    .replace(/^\s*R\d+\s*:\s*/i, "")
    .replace(/\(.*?\)\s*$/, "");
  const declined = body.match(/declined\s*:?\s*(.*)$/i);
  const text = declined ? declined[1] : body;
  const d = direction(text);
  // a declined ask settles its opposite: asking it again reverses the ledger
  return { d: declined ? (opposite(d) ?? "") : d, w: words(text.replace(/^\s*[a-z]+/i, "")) };
}

const sameElement = (a, b, ea = "", eb = "") => {
  if (!a.size || !b.size) return ea.trim().toLowerCase() === eb.trim().toLowerCase() && ea.trim() !== "";
  const shared = [...a].filter((w) => b.has(w)).length;
  return shared >= Math.min(2, a.size, b.size) && overlap(a, b) >= 0.5;
};

function appendRoundConflicts(fixes, conflicts) {
  for (let a = 0; a < fixes.length; a++)
    for (let b = a + 1; b < fixes.length; b++) {
      const [x, y] = [fixes[a], fixes[b]];
      if (x.judge !== y.judge && x.d && opposite(x.d) === y.d && sameElement(x.w, y.w, x.element, y.element))
        conflicts.push({ kind: "round", element: x.element, asks: [`${x.judge}: ${x.fix}`, `${y.judge}: ${y.fix}`] });
    }
}

/** Fixes that ask opposite things on one element, in this round or against the ledger. */
export function conflicts(byJudge, decisions = "") {
  const fixes = byJudge.flatMap(({ judge, issues }) =>
    issues.map((i) => ({ judge, element: i.element, fix: i.fix, d: direction(i.fix), w: words(i.element) })),
  );
  const out = [];
  // one fix per issue: "X or Y" leaves the builder to choose, so settle it first
  for (const f of fixes)
    if (/\bor\b/i.test(f.fix)) out.push({ kind: "ambiguous", element: f.element, asks: [`${f.judge}: ${f.fix}`] });
  appendRoundConflicts(fixes, out);
  for (const line of String(decisions)
    .split("\n")
    .filter((l) => l.trim())) {
    const e = ledgerEntry(line);
    for (const f of fixes)
      if (e.d && opposite(e.d) === f.d && sameElement(f.w, e.w))
        out.push({ kind: "ledger", element: f.element, asks: [`ledger: ${line.trim()}`, `${f.judge}: ${f.fix}`] });
  }
  return out;
}

// A reply counts when it has an ISSUE line or the single line NONE, the two forms that the prompt
// asks for. Anything else (empty, a refusal) is `incomplete`: no review must not score 10.
const replies = (dir) =>
  readdirSync(dir)
    // judge replies only: the round's context and decisions sit beside them
    .filter((f) => f.endsWith(".txt") && !["context.txt", "decisions.txt"].includes(f))
    .sort()
    .map((f) => {
      const text = readFileSync(join(dir, f), "utf8");
      const none = /^\s*NONE\s*$/m.test(text);
      const issues = none ? [] : parse(text);
      const incomplete = !none && issues.length === 0;
      return { judge: f.replace(/\.txt$/, ""), issues, score: scoreOf(issues), incomplete };
    });

export const NOISE = 0.3; // judging-protocol.md rule 7: a smaller change of the panel mean is noise
export const MAX_ROUNDS = 8;

/**
 * Rule 7 on a series of panel means (index 0 = the baseline before round 1): after two rounds in a
 * row inside the noise band, one structural round; if that is inside the band too, stop.
 * Returns the last round to run and why.
 */
export function stopRound(means, target = Infinity) {
  let flat = 0;
  let structural = false;
  // a change of exactly 0.30 or less (rounded to 0.01) is noise
  const flatStep = (r) => Math.round(Math.abs(means[r] - means[r - 1]) * 100) / 100 <= NOISE;
  for (let r = 1; r < means.length; r++) {
    if (means[r] >= target) return { round: r, reason: "target" };
    if (structural) {
      if (flatStep(r)) return { round: r, reason: "stall" };
      flat = 0;
    } else {
      flat = flatStep(r) ? flat + 1 : 0;
    }
    structural = flat === 2;
    if (r >= MAX_ROUNDS) return { round: r, reason: "budget" };
  }
  return { round: means.length - 1, reason: structural ? "structural round next" : "continue" };
}

/** Conflicts for a round folder; the ledger defaults to <dir>/decisions.txt (may be absent). */
export function roundConflicts(dir, decisionsFile = "") {
  let ledger = "";
  try {
    ledger = readFileSync(decisionsFile || join(dir, "decisions.txt"), "utf8");
  } catch (e) {
    // only a missing default ledger is fine; a named or unreadable one must not pass silently
    if (decisionsFile || e.code !== "ENOENT") throw e;
  }
  return conflicts(replies(dir), ledger);
}

export function score(dir, target = 8) {
  const all = replies(dir);
  const byJudge = all.filter((j) => !j.incomplete);
  const scores = byJudge.map((j) => j.score);
  const mean = scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 100) / 100 : 0;
  return {
    judges: byJudge.map(({ judge, score, issues }) => ({ judge, score, issues: issues.length })),
    mean,
    min: scores.length ? Math.min(...scores) : 0,
    at_target: scores.filter((s) => s >= target).length,
    target,
    incomplete: all.filter((j) => j.incomplete).map((j) => `${j.judge}.txt`),
    consensus: consensus(byJudge),
  };
}

const arg = (k, d = "") => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};

// run as a command (also through a symlinked path such as /tmp on macOS)
const main = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (main) {
  const cmd = process.argv[2];
  if (cmd === "lenses") {
    for (const [k, v] of Object.entries(LENSES)) console.log(`${k}\t${v}`);
  } else if (cmd === "prompt") {
    const read = (f) => (f ? readFileSync(f, "utf8").trim() : "");
    console.log(
      prompt({
        lens: arg("lens", "overall"),
        shots: arg("shots", "."),
        context: read(arg("context")),
        decisions: read(arg("decisions")),
      }),
    );
  } else if (cmd === "score") {
    const r = score(process.argv[3], Number(arg("target", "8")));
    if (process.argv.includes("--json")) console.log(JSON.stringify(r, null, 2));
    else {
      for (const j of r.judges) console.log(`${j.judge}\t${j.score}\t(${j.issues} issues)`);
      console.log(`mean ${r.mean} · min ${r.min} · ${r.at_target}/${r.judges.length} at ${r.target}+`);
      for (const c of r.consensus)
        console.log(`- [${c.judges} judges] ${c.element}: ${c.problem} -> ${c.fixes.join(" / ")}`);
      if (r.incomplete.length)
        console.log(`incomplete: ${r.incomplete.join(", ")} (no ISSUE line and no NONE); run these judges again`);
    }
    process.exitCode = r.judges.length && !r.incomplete.length && r.min >= r.target ? 0 : 1;
  } else if (cmd === "stop") {
    const r = stopRound(
      (
        process.argv
          .slice(3)
          .join(" ")
          .split("--")[0]
          .match(/[\d.]+/g) ?? []
      ).map(Number),
      Number(arg("target", "Infinity")),
    );
    console.log(`round ${r.round}: ${r.reason}`);
    process.exitCode = ["stall", "budget", "target"].includes(r.reason) ? 0 : 1;
  } else if (cmd === "conflicts") {
    const c = roundConflicts(process.argv[3], arg("decisions"));
    if (process.argv.includes("--json")) console.log(JSON.stringify(c, null, 2));
    else {
      for (const x of c) console.log(`- ${x.kind} conflict on ${x.element}: ${x.asks.join("  <>  ")}`);
      console.log(c.length ? `${c.length} conflicts: build none; settle each in decisions.txt` : "no conflicts");
    }
    process.exitCode = c.length ? 1 : 0;
  } else {
    console.error("usage: judge.mjs lenses | prompt --lens <l> --shots <dir> | score <dir> | conflicts <dir>");
    process.exitCode = 2;
  }
}
