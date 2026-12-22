import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error — pure-ESM .mjs sibling; vitest resolves it via Node ESM.
import { awkVFindings } from "../../scripts/lint-awk-v.mjs";

const hooks = resolve(import.meta.dirname, "../../hooks");

describe("awk -v values in hooks (#2513)", () => {
  it.each([
    ["a literal with a line break", `awk -v list="a\nb" 'BEGIN{}'`],
    ["a $'\\n' literal", `awk -v list=$'a\\nb' 'BEGIN{}'`],
    ["an inline command substitution", `awk -v list="$(cat "$f")" 'BEGIN{}'`],
    ["an array", `awk -v list="\${names[*]}" 'BEGIN{}'`],
    ["an attached -v", `list="a\nb"\nawk -F: -vlist="$list" 'BEGIN{}'`],
    ["a list built by appending", `rows="$rows$id\n"\nawk -v rows="$rows" 'BEGIN{}'`],
    ["a list made by tr", `J="$(tr ',' '\\n' <"$f" | sort -u)"\nawk -v j="$J" 'BEGIN{}'`],
    ["a list split after a one-line cut", `J="$(head -1 "$f" | tr ',' '\\n' | sort -u)"\nawk -v j="$J" 'BEGIN{}'`],
    ["a part of such a list", `L="$(cat "$f")"\nJ="\${L%%:*}"\nawk -v j="$J" 'BEGIN{}'`],
    ["a call over two lines", `rows="$(cat "$f")"\nawk -F'\\t' -v n=1 \\\n  -v rows="$rows" 'BEGIN{}'`],
    ["a quote before the name", `rows="$(cat "$f")"\nawk -v "list=$rows" 'BEGIN{}'`],
    ["a name on the next line", `rows="$(cat "$f")"\nawk -v \\\n  rows="$rows" 'BEGIN{}'`],
    ["a second -v after a substitution", `rows="$(cat "$f")"\nx="$(awk -v n="$(date +%F)" -v rows="$rows" 'BEGIN{}')"`],
  ])("rejects %s", (_name, source) => {
    expect(awkVFindings(source)).toHaveLength(1);
  });

  it.each([
    ["ENVIRON", `rows="$(cat "$f")"\nROWS="$rows" awk 'BEGIN { print ENVIRON["ROWS"] }'`],
    ["one-line values", `s="$(date +%F)"\nawk -v s="$s" -v n="\${N:+1}" -v k=$((1 + 2)) 'BEGIN{}'`],
    ["a list cut to one line", `j="$(sort "$f" | head -1)"\nawk -v j="$j" 'BEGIN{}'`],
    ["a command that prints one line", `awk -v stamp="$(date +%F)" 'BEGIN{}'`],
    ["the first line of a list", `rows="$(cat "$f")"\nawk -v first="\${rows%%$'\\n'*}" 'BEGIN{}'`],
    ["a comment", `# awk -v list="$(cat f)"`],
    ["another command's -v", `rows="$(cat "$f")"\nawk '1' "$f" | grep -v "status=$rows"`],
  ])("accepts %s", (_name, source) => {
    expect(awkVFindings(source)).toEqual([]);
  });

  it("finds nothing in the hooks", () => {
    const files = readdirSync(hooks, { recursive: true, encoding: "utf8" }).filter(
      (file) => file.endsWith(".sh") && !file.endsWith(".test.sh"),
    );
    const found = files.flatMap((file) =>
      awkVFindings(readFileSync(join(hooks, file), "utf8")).map((finding: string) => `${file}:${finding}`),
    );
    expect(files.length).toBeGreaterThan(0);
    expect(found).toEqual([]);
  });
});
