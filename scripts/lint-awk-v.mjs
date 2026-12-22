// Finds `awk -v name=value` calls in shell hooks whose value can hold a line
// break. The one true awk (macOS before 27) exits 2 on that (#2513). The check
// reads the text and runs nothing, so it reports only the forms it can prove:
// a line break written in the value, a command that prints a list, an array, or
// a variable that the same file fills with a list.

// The closer that the character at `i` opens, or undefined.
function opens(text, i, top) {
  const c = text[i];
  if (c === "$" && text[i + 1] === "(") return ")";
  if (c === "$" && text[i + 1] === "{") return "}";
  if (c === '"' || (c === "'" && top !== '"')) return c;
  return c === "(" && top === ")" ? ")" : undefined;
}

// Reads the character at `i`, keeps the stack of open quotes and brackets, and
// returns the last index it used, or -1 where the word ends.
function step(text, i, open) {
  const c = text[i];
  const top = open.at(-1);
  if (c === "\\" && top !== "'") return i + 1;
  if (c === top) open.pop();
  else if (top !== "'") {
    const closer = opens(text, i, top);
    if (closer) {
      open.push(closer);
      return c === "$" ? i + 1 : i;
    }
    if (!top && /[\s;|&<>)]/.test(c)) return -1;
  }
  return i;
}

// One shell word from `start`, with quotes and nested $( ) kept whole.
function word(text, start) {
  const open = [];
  let i = start;
  while (i < text.length) {
    const used = step(text, i, open);
    if (used < 0) break;
    i = used + 1;
  }
  return text.slice(start, i);
}

// The value without the parts that cannot bring a line break into it.
const trimmed = (value) =>
  value
    .replace(/\$\(\([\s\S]*?\)\)/g, "0")
    .replace(/\$\{#\w+\}/g, "0")
    .replace(/\$\{\w+:\+([^}$]*)\}/g, "$1")
    // The first or the last line of a variable.
    .replace(/\$\{\w+(%%\$'\\n'\*|##\*\$'\\n')\}/g, "0");

// The value split into its command substitutions and the text around them.
function split(value) {
  const found = [];
  let rest = value;
  for (let at = rest.indexOf("$("); at >= 0; at = rest.indexOf("$(")) {
    found.push(word(rest, at));
    rest = rest.slice(0, at) + rest.slice(at + found.at(-1).length);
  }
  return { found, rest };
}

// `${x%%$'\n'*}` removes text, so its pattern does not count.
const withoutRemovals = (value) => value.replace(/(\$\{\w+)(%%?|##?)(?:\$'[^']*'|[^}])*\}/g, "$1}");

const NEWLINE_LITERAL = /\$'[^']*\\n[^']*'/;
const usedNames = (value) => [...value.matchAll(/\$\{?([A-Za-z_]\w*)/g)].map((m) => m[1]);
const ARRAY = /\$[@*]|\$\{\w+\[[@*]\]/;

// A command substitution whose output is a list: cat, or sort and tr to lines,
// with no later cut to one line.
function listCommand(value) {
  if (!value.replace(/^"/, "").startsWith("$(")) return false;
  const makers = [...value.matchAll(/^"?\$\(\s*cat\b|\btr [^|]*['"]\\n['"]|\|\s*(?:LC_ALL=C )?sort\b/g)];
  if (makers.length === 0) return false;
  return !/\b(head -(n ?)?1\b|tail -(n ?)?1\b|wc\b|tr -d [^|]*\\n)/.test(value.slice(makers.at(-1).index));
}

function listVariables(text) {
  const assigned = [...text.matchAll(/(?:^|[\s;&|{(])([A-Za-z_]\w*)\+?=/g)].map((m) => [
    m[1],
    word(text, m.index + m[0].length),
  ]);
  const lists = new Set();
  for (let size = -1; size !== lists.size; ) {
    size = lists.size;
    for (const [name, value] of assigned) {
      const own = withoutRemovals(split(trimmed(value)).rest);
      if (
        own.includes("\n") ||
        NEWLINE_LITERAL.test(own) ||
        listCommand(value) ||
        usedNames(own).some((n) => lists.has(n))
      )
        lists.add(name);
    }
  }
  return lists;
}

function breaksLine(value, lists) {
  const { found, rest } = split(trimmed(value));
  return (
    rest.includes("\n") ||
    NEWLINE_LITERAL.test(withoutRemovals(rest)) ||
    found.some(listCommand) ||
    ARRAY.test(rest) ||
    usedNames(rest).some((name) => lists.has(name))
  );
}

// The value of the -v that `match` starts, also when a quote opens before the name.
function flagValue(text, match) {
  const [all, quote] = match;
  if (!quote) return word(text, match.index + all.length);
  const quoted = word(text, match.index + all.indexOf(quote));
  return quote + quoted.slice(quoted.indexOf("=") + 1);
}

// The simple command that the end of `line` belongs to: the text after the last
// pipe or separator that is not in quotes, also inside $( ).
function lastCommand(line) {
  const open = [];
  const outer = [];
  let start = 0;
  let i = 0;
  while (i < line.length) {
    const depth = open.length;
    const code = depth === 0 || open.at(-1) === ")";
    const used = step(line, i, open);
    if (open.length > depth && open.at(-1) === ")") {
      outer.push(start);
      start = used + 1;
    } else if (open.length < depth && line[i] === ")") start = outer.pop();
    else if (code && /[|;&]/.test(line[i])) start = i + 1;
    i = used < 0 ? i + 1 : used + 1;
  }
  return line.slice(start);
}

export function awkVFindings(source) {
  // Comment lines and line continuations go, but each line keeps its number.
  const text = source
    .replace(/\r/g, "")
    .replace(/^[ \t]*#.*$/gm, "")
    .replace(/\\\n/g, " \r");
  const lists = listVariables(text);
  const findings = [];
  for (const match of text.matchAll(/(?<=\s)-v\s*(["']?)([A-Za-z_]\w*)=/g)) {
    const before = text.slice(0, match.index);
    const command = before.slice(before.lastIndexOf("\n") + 1);
    if (!/(^|[\s(/])awk\s/.test(lastCommand(command))) continue;
    if (!breaksLine(flagValue(text, match), lists)) continue;
    const line = before.split("\n").length + before.split("\r").length - 1;
    findings.push(`${line}: awk -v ${match[2]}= can hold a line break; pass it through ENVIRON`);
  }
  return findings;
}
