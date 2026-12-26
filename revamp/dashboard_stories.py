"""Render the acceptance-story part of the revamp plan page from run results.

Usage: python3 -I dashboard_stories.py <last-run.tsv> [<baseline.tsv>]
Prints JSON: {"green": n, "total": n, "kpi": html, "section": html}.
The counts, statuses and reasons come only from the TSV, and only when its
.receipt (written by run.sh) holds the TSV's sha256 and the same counts.
The baseline line comes only from the baseline TSV, so it never moves.
"""
import hashlib
import html
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
MILESTONE = {
    'S01': 'M1', 'S02': 'M3, M15', 'S03': 'M3, M15', 'S04': 'M15', 'S05': 'M3', 'S06': 'M9', 'S07': 'M9',
    'S08': 'M4', 'S09': 'M9 (after M4)', 'S10': 'M5, M6', 'S11': 'M8', 'S12': 'M12', 'S13': 'M8, M14',
    'S14': 'M7', 'S15': 'M11', 'S16': 'M11', 'S17': 'M14', 'S18': 'M15', 'S19': 'M8',
    'S20': 'M3', 'S21': 'M3, M15', 'S22': 'M8', 'S23': 'M8', 'S24': 'M11', 'S25': 'M1 (prep, then every stream)',
    'S26': 'M3', 'S27': 'M15', 'S28': 'M15', 'S29': 'M15',
}
PILL = {'green': ('pass', 'green'), 'red': ('fail', 'red'), 'incomplete': ('todo', 'incomplete')}


def read_tsv(path):
    rows = {}
    with open(path) as f:
        lines = f.read().splitlines()
    if not lines or lines[0].split('\t')[:3] != ['story', 'status', 'reason']:
        raise SystemExit('not a run TSV: %s' % path)
    for line in lines[1:]:
        parts = (line.split('\t') + ['', '', ''])[:3]
        if parts[1] not in PILL:
            raise SystemExit('bad status %r in %s' % (parts[1], path))
        if parts[0] in rows:
            raise SystemExit('story %s has more than one row in %s' % (parts[0], path))
        rows[parts[0]] = (parts[1], parts[2])
    return rows


def read_receipt(path):
    out = {}
    if os.path.exists(path):
        for line in open(path).read().splitlines():
            k, _, v = line.partition('=')
            out[k] = v
    return out


def check_receipt(run_path, run, rec):
    """The receipt must be run.sh's own: it names this exact TSV and its counts."""
    need = ('finished', 'revision', 'results', 'green', 'red', 'incomplete', 'tsv_sha256')
    missing = [k for k in need if not rec.get(k)]
    if missing:
        raise SystemExit('no run.sh receipt for %s (missing: %s)' % (run_path, ', '.join(missing)))
    with open(run_path, 'rb') as f:
        if hashlib.sha256(f.read()).hexdigest() != rec['tsv_sha256']:
            raise SystemExit('the receipt does not match %s (sha256 differs)' % run_path)
    counts = {'results': len(run)}
    for st in PILL:
        counts[st] = sum(1 for v in run.values() if v[0] == st)
    for k, v in counts.items():
        if rec[k] != str(v):
            raise SystemExit('the receipt says %s=%s, the TSV has %d' % (k, rec[k], v))


def stories():
    text = open(os.path.join(HERE, 'STORIES.md')).read()
    out = []
    for m in re.finditer(r'^\| (S\d\d) \| (.+?) \| (.+?) \|$', text, re.M):
        out.append(m.groups())
    return out


def code(s):
    return re.sub(r'`([^`]+)`', lambda m: '<code>%s</code>' % m.group(1), html.escape(s, quote=False))


def render(run_path, base_path=None):
    run = read_tsv(run_path)
    rec = read_receipt(run_path + '.receipt')
    check_receipt(run_path, run, rec)
    st = stories()
    ids = [s[0] for s in st]
    if sorted(run) != sorted(ids):
        raise SystemExit('run TSV ids differ from STORIES.md')
    total = len(ids)
    green = sum(1 for s in ids if run[s][0] == 'green')
    inc = sum(1 for s in ids if run[s][0] == 'incomplete')
    base = ''
    if base_path:
        b = read_tsv(base_path)
        bg = sum(1 for v in b.values() if v[0] == 'green')
        m = re.search(r'(\d{4}-\d{2}-\d{2})', os.path.basename(base_path))
        base = 'Baseline %s: %d of %d green (kept as history).' % (m.group(1) if m else 'recorded', bg, len(b))
    when = rec.get('finished', 'time not recorded')
    revision = rec.get('revision', 'revision not recorded')
    rows = []
    for sid, story, green_when in st:
        status, why = run[sid]
        cls, label = PILL[status]
        rows.append('<tr><td class="n">%s</td><td>As the owner, I %s</td><td>%s</td>'
                    '<td><span class="pill %s">%s</span> %s</td><td class="n">%s</td></tr>' % (
                        sid, code(story), code(green_when), cls, label, html.escape(why), MILESTONE.get(sid, '')))
    kpi = '<div><a href="#stories"><b>%d of %d</b></a><span>stories green (acceptance checks, run %s)</span></div>' % (
        green, total, html.escape(when))
    section = (
        '<p><b>%d of %d stories are green</b> in the last run (%s, suite revision <code>%s</code>); '
        '%d incomplete (evidence could not be read). %s</p>\n'
        '<div class="tw"><table>\n<tr><th>Id</th><th>Story</th><th>Green when</th><th>Status in the last run</th><th>Milestone</th></tr>\n'
        '%s\n</table></div>' % (green, total, html.escape(when), html.escape(revision), inc, html.escape(base), '\n'.join(rows)))
    return {'green': green, 'total': total, 'incomplete': inc, 'kpi': kpi, 'section': section}


if __name__ == '__main__':
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    print(json.dumps(render(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None)))
