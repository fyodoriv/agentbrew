"""Render the "Before we start" tables of the revamp plan page from one record.

Usage: python3 -I dashboard_prestart.py <prestart.tsv> <streams.tsv> [<states.json>]
Prints JSON: {"first", "rules", "questions", "streams"} (HTML) and exits 0,
or prints every mismatch and exits 1. states.json maps an id ("#1672", "D3",
"R1", "dotfiles#989") to "open", "closed" or "pending"; without it the status
column decides. Each milestone waits on its own entry checks. Submission checks gate submission.

States: a row's own id wins, then its task id, then its status column.

Checks: every row has a unique id; each blocker of a milestone is an entry
check of the stream that owns the milestone, and each entry check blocks one
of its stream's milestones; every row has an owner, a task, a status and a
day-1 effect (a "dropped" one needs no owner or task); every unset date in
data/rollout.tsv and every issue under METRICS.md "Not measured yet" has a
row; every story in STORIES.md is in exactly one stream, which owns one of
the story's milestones on the stories table.
"""
import html
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
# Keep __pycache__ out of the repo: python3 -I ignores PYTHONDONTWRITEBYTECODE.
sys.dont_write_bytecode = True
from dashboard_stories import MILESTONE  # noqa: E402

PRE_HEAD = ['id', 'kind', 'what', 'owner', 'task', 'status', 'blocks', 'day1']
STREAM_HEAD = ['stream', 'name', 'milestones', 'entry', 'stories']


def read(path, head):
    lines = open(path).read().splitlines()
    if not lines or lines[0].split('\t') != head:
        raise SystemExit('wrong header in %s' % path)
    rows = []
    for n, line in enumerate(lines[1:], 2):
        parts = line.split('\t')
        if len(parts) != len(head):
            raise SystemExit('%s line %d has %d columns, not %d' % (path, n, len(parts), len(head)))
        rows.append(dict(zip(head, parts)))
    return rows


def split(v):
    return [] if v in ('', '-') else v.split(',')


def problems(pre, streams):
    out = []
    ids = set()
    for r in pre:
        if r['id'] in ids:
            out.append('%s has duplicate rows in the record' % r['id'])
        ids.add(r['id'])
    owner = {}
    for s in streams:
        for m in split(s['milestones']):
            owner[m] = s
    for r in pre:
        for m in split(r['blocks']):
            s = owner.get(m)
            if s is None:
                out.append('%s blocks %s, which no stream owns' % (r['id'], m))
            elif r['id'] not in split(s['entry']):
                out.append('%s blocks %s but is not an entry check of stream %s' % (r['id'], m, s['stream']))
        dropped = r['status'].startswith('dropped')
        for k in ('owner', 'task', 'status', 'day1'):
            if r[k] in ('', '-') and not (dropped and k in ('owner', 'task')):
                out.append('%s %s has no %s' % (r['kind'], r['id'], k))
    blocks = {r['id']: set(split(r['blocks'])) for r in pre}
    seen = {}
    for s in streams:
        ms = set(split(s['milestones']))
        for e in split(s['entry']):
            if e not in ids:
                out.append('stream %s entry %s is not in the record' % (s['stream'], e))
            elif not blocks[e] & ms:
                out.append('stream %s waits on %s, which blocks none of %s' % (s['stream'], e, s['milestones']))
        for sid in split(s['stories']):
            seen.setdefault(sid, []).append(s['stream'])
            mine = set(re.findall(r'M\d+', MILESTONE.get(sid, '')))
            if not mine & ms:
                out.append('%s is in stream %s, but its milestones (%s) are not' % (sid, s['stream'], MILESTONE.get(sid, 'none')))
    decisions = read(os.path.join(HERE, 'decisions.tsv'), ['id', 'answer', 'source', 'due', 'trigger'])
    decision_ids = {r['id'] for r in decisions}
    if not any(r['kind'] == 'question' and r['task'] == 'stablyai/orca#60746' for r in pre):
        out.append('stablyai/orca#60746 has no prestart question')
    rollout = os.environ.get('REVAMP_ROLLOUT') or os.path.join(HERE, 'data', 'rollout.tsv')
    for line in open(rollout).read().splitlines()[1:]:
        change, _, date = line.partition('\t')
        if date.strip() in ('', '-') and change not in ids:
            out.append('rollout date %s is unset and has no prestart row' % change)
        if date.strip() in ('', '-') and change not in decision_ids:
            out.append('rollout date %s is unset and has no decision row' % change)
    metrics = open(os.path.join(HERE, 'METRICS.md')).read()
    gap = re.search(r'^## Not measured yet\n(.*?)(?=^## |\Z)', metrics, re.M | re.S)
    for num in sorted(set(re.findall(r'\[#(\d+)\]', gap.group(1) if gap else ''))):
        if '#' + num not in ids:
            out.append("METRICS.md 'Not measured yet' names #%s, which has no prestart row" % num)
    story_ids = re.findall(r'^\| (S\d\d) \|', open(os.path.join(HERE, 'STORIES.md')).read(), re.M)
    for sid in story_ids:
        if len(seen.get(sid, [])) != 1:
            out.append('%s is in %d streams, not 1' % (sid, len(seen.get(sid, []))))
    return out


def cell(s):
    return html.escape(s, quote=False)


def table(head, rows):
    h = ''.join('<th>%s</th>' % x for x in head)
    b = '\n'.join('<tr>%s</tr>' % ''.join('<td>%s</td>' % c for c in r) for r in rows)
    return '<div class="tw"><table>\n<tr>%s</tr>\n%s\n</table></div>' % (h, b)


def render(pre, streams, states):
    def state(r):
        # the row's own id wins; a closed task closes the rule or question that points at it
        own = states.get(r['id'])
        linked = states.get(r['task']) if r['kind'] in ('rule', 'question') else None
        return own or linked or r['status']
    status = {r['id']: state(r) for r in pre}
    first = [(cell(r['what']), cell(r['owner']), cell(r['blocks'].replace(',', ', ')), cell(r['day1']),
              '%s %s' % (cell(r['task']), cell(status[r['id']])))
             for r in pre if r['kind'] in ('task', 'gate', 'decision', 'submission')]
    rule_labels = {'N2': 'Issue-link rule', 'N7': 'Docs-change rule'}
    rules = [(cell(rule_labels.get(r['id'], r['id'])), cell(r['what']), cell(r['owner']), cell(r['task']), cell(status[r['id']]), cell(r['day1']))
             for r in pre if r['kind'] == 'rule']
    questions = [(cell(r['id']), cell(r['what']), cell(r['owner']), cell(r['task']), cell(status[r['id']]), cell(r['day1']))
                 for r in pre if r['kind'] == 'question']
    srows = []
    decision_exits = {
        'M2': 'Readiness judges pass the replacement research and ranked list.',
        'M10': 'D7: Record the workflow pilot keep/drop result. Drop at the deadline without an answer. Checked by bash revamp/pilots.sh.',
        'M13': 'D8: Record the Agent Plugins trial keep/drop result. Drop at the deadline without an answer. Checked by bash revamp/pilots.sh.',
    }
    milestone_waiting = {}
    submission_waiting = {}
    for s in streams:
        for milestone in split(s['milestones']):
            entry = []
            submission = []
            checks = []
            for row in pre:
                if milestone not in split(row['blocks']):
                    continue
                label = row['task'] if row['kind'] == 'question' else row['id']
                closed = status[row['id']] == 'closed'
                checks.append('%s %s' % ('&#10003;' if closed else '&#10007;', cell(label)))
                if row['kind'] == 'submission':
                    submission_waiting.setdefault(milestone, submission)
                    if not closed:
                        submission.append(label)
                elif not closed:
                    entry.append(label)
            milestone_waiting[milestone] = entry
            today = 'waits on ' + ', '.join(entry) if entry else 'starts'
            if submission:
                today += ' (submission waits on %s)' % ', '.join(submission)
            exits = [sid for sid, milestones in MILESTONE.items()
                     if milestone in milestones.split(' (')[0].split(', ')]
            if milestone in decision_exits:
                exits.append(decision_exits[milestone])
            srows.append(('%s &middot; %s' % (cell(s['stream']), cell(s['name'])), cell(milestone),
                          ' '.join(checks), cell(today), cell(', '.join(exits))))
    return {
        'first': table(['Item', 'Who acts', 'Blocks', 'Effect on day 1', 'Task'], first),
        'rules': table(['Id', 'Rule', 'Owner', 'Task', 'Status', 'Effect on day 1'], rules),
        'questions': table(['Id', 'Not checked yet', 'Owner', 'Task', 'Status', 'Effect on day 1'], questions),
        'streams': table(['Stream', 'Milestones', 'Checks', 'Today', 'Done when green'], srows),
        'milestone_waiting': milestone_waiting,
        'submission_waiting': submission_waiting,
        'waiting': {s['stream']: [e for e in split(s['entry']) if status.get(e) != 'closed'] for s in streams},
    }


if __name__ == '__main__':
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    pre = read(sys.argv[1], PRE_HEAD)
    streams = read(sys.argv[2], STREAM_HEAD)
    states = json.load(open(sys.argv[3])) if len(sys.argv) > 3 else {}
    bad = problems(pre, streams)
    if bad:
        print('\n'.join(bad))
        sys.exit(1)
    print(json.dumps(render(pre, streams, states)))
