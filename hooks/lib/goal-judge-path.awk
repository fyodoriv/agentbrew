# agentbrew/hooks/lib/goal-judge-path.awk
#
# Prints a judge's promise from its report: the last line that starts with
# "Path to <min>:" (after heading, list, quote, number, and bold marks) and
# every line after it, inner headings, bold items, and fenced checks
# included, up to the verdict block (plain or bold). Prints nothing when the
# report has no such line. goal-overseer-prompt.sh quotes this text, and
# goal-judges-before-stop checks that a low verdict has one (issue #1404).
#
# Usage: awk -v min=<RUN_GOAL_JUDGE_MIN> -f goal-judge-path.awk <report>
# The heading follows the minimum, so a bar of 7 wants "Path to 7:".

BEGIN { if (min == "") min = "8"; want = "Path to " min ":" }
done { next }
/^[*_ \t]*GOAL-JUDGE-VERDICT/ { done = 1; next }
{ l = $0; sub(/^[#*_ >-]*([0-9]+[.)][ \t]*)?[*_]*/, "", l) }
index(l, want) == 1 { buf = $0 "\n"; on = 1; next }
on { buf = buf $0 "\n" }
END { printf "%s", buf }
