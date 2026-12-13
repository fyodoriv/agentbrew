"""Render the plan's "Ready to work" section and its latest log entry from one delivery record.

Usage: python3 -I dashboard_delivery.py <delivery.json>
Prints JSON: {"ready": html, "log": [time, text]}. Exits non-zero, with the reason,
when the record contradicts itself, so the page never shows two delivery states.

The record (one JSON object, stamped with the time it was checked):
  checked_at   "YYYY-MM-DD HH:MM TZ"
  suite        {"branch", "local_commit"}
  pr           {"url", "number", "state": "draft"|"open"|"merged", "head_sha", "checked_with"},
               plus "merge_commit" when merged: a merged PR takes no new commits
  repos        {"<repo>": {"tag": {"sha"} or {"blocked": "<why>"}, "tasks": [{"ref", "url", "what"}]}}
  log          {"time", "text"}
Every repo needs an undo-tag result (a sha, or the reason it is blocked) and a first task.
"""
import html
import json
import re
import sys

REPOS = ('agentbrew', 'dotfiles', 'tasks.md', 'careerbrew')
STALE = re.compile(r'not pushed|being pushed|unpushed|awaits? (a )?push', re.I)


def problems(rec):
    out = []
    for key in ('checked_at', 'suite', 'pr', 'repos', 'log'):
        if key not in rec:
            out.append('missing %s' % key)
    if out:
        return out
    pr, suite = rec['pr'], rec['suite']
    if pr.get('state') not in ('draft', 'open', 'merged'):
        out.append('pr.state must be draft, open or merged')
    if not re.fullmatch(r'https://github\.com/[^/]+/[^/]+/pull/\d+', pr.get('url', '')):
        out.append('pr.url is not a pull request link')
    if not re.fullmatch(r'[0-9a-f]{7,40}', pr.get('head_sha', '')):
        out.append('pr.head_sha is not a commit')
    if not re.fullmatch(r'[0-9a-f]{7,40}', suite.get('local_commit', '')):
        out.append('suite.local_commit is not a commit')
    if pr.get('state') == 'merged' and not re.fullmatch(r'[0-9a-f]{7,40}', pr.get('merge_commit', '')):
        out.append('a merged pr needs merge_commit')
    for name, value in (('log.text', rec['log'].get('text', '')), ('suite.note', suite.get('note', ''))):
        if STALE.search(value):
            out.append('%s says the branch is not pushed, but a pull request exists' % name)
    for repo in REPOS:
        r = rec['repos'].get(repo)
        if not r:
            out.append('no entry for %s' % repo)
            continue
        tag = r.get('tag', {})
        if not (re.fullmatch(r'[0-9a-f]{7,40}', tag.get('sha', '')) or tag.get('blocked')):
            out.append('%s: undo tag needs a sha or the reason it is blocked' % repo)
        if not r.get('tasks'):
            out.append('%s: no first task' % repo)
        for t in r.get('tasks', []):
            if not re.fullmatch(r'https://github\.com/[^/]+/[^/]+/issues/\d+', t.get('url', '')):
                out.append('%s: task %s has no issue link' % (repo, t.get('ref', '?')))
    return out


def render(rec):
    bad = problems(rec)
    if bad:
        raise SystemExit('delivery record rejected: ' + '; '.join(bad))
    pr, suite = rec['pr'], rec['suite']
    if pr['state'] == 'merged':
        head = ('It merged as <code>%s</code> (its last head was <code>%s</code>); the suite commit this page was built from is <code>%s</code>.'
                % (pr['merge_commit'][:8], pr['head_sha'][:8], suite['local_commit'][:8]))
    same = suite['local_commit'][:7] == pr['head_sha'][:7]
    head = head if pr['state'] == 'merged' else ('Its head is <code>%s</code>, the suite commit this page was built from.' % pr['head_sha'][:8]) if same else (
        'Its head is <code>%s</code>; the newer suite commit <code>%s</code> goes to the same PR when the runner pushes next.'
        % (pr['head_sha'][:8], suite['local_commit'][:8]))
    tags, rows = [], []
    for repo in REPOS:
        r = rec['repos'][repo]
        t = r['tag']
        tags.append('<li><b>%s:</b> %s</li>' % (repo, (
            'tag on origin at <code>%s</code>' % t['sha'][:8]) if t.get('sha') else 'blocked: %s' % html.escape(t['blocked'])))
        for i, task in enumerate(r['tasks']):
            rows.append('<tr><td>%s</td><td><a href="%s">%s</a></td><td>%s</td></tr>' % (
                repo if i == 0 else '', html.escape(task['url']), html.escape(task['ref']), task.get('what', '')))
    ready = '''<section aria-labelledby="ready">
<span class="step">0b · Start here</span>
<h2 id="ready">Ready to work</h2>
<p class="sub">From the delivery record checked %s.</p>
<ul>
<li><b>Acceptance suite:</b> <a href="%s">PR #%s</a> (%s) on branch <code>%s</code>. %s</li>
<li><b>Open questions Q1–Q3:</b> answered by you on 2026-12-07 with the recommended options (<code>revamp/decisions.tsv</code>).</li>
</ul>
<h3>Undo tag <code>pre-revamp-2026-12</code></h3>
<ul>%s</ul>
<h3>First tasks, per repo</h3>
<div class="tw"><table>
<tr><th>Repo</th><th>Task</th><th>What</th></tr>
%s
</table></div>
</section>
''' % (html.escape(rec['checked_at']), html.escape(pr['url']), pr.get('number', ''), html.escape(pr['state']),
       html.escape(suite['branch']), head, ''.join(tags), '\n'.join(rows))
    return {'ready': ready, 'log': [rec['log']['time'], rec['log']['text']]}


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    print(json.dumps(render(json.load(open(sys.argv[1])))))
