"""Evidence check for the revamp research page (issue #1630).

A table cell that says "verified" or "in use" claims a run on this Mac. This check
fails each such cell that quotes no command or no date. It parses the page with the
standard library and never runs a command: a page is data, not a script.

A label is the word "verified" or the phrase "in use" in the visible text of a cell
(code spans are skipped). "unverified", "not verified" and a quoted "verified" (a tool's
own status word) are not labels. A labelled cell needs:
  1. a <code> span that holds a command (a program name and at least one argument), and
  2. an ISO date (YYYY-MM-DD) in the same cell.

Run: python3 -I revamp/research_evidence_check.py PAGE.html          lint, exit 1 on a gap
     python3 -I revamp/research_evidence_check.py --list PAGE.html   one TSV row per command
Exit: 0 no gap; 1 at least one labelled cell lacks a command or date; 2 usage.
--list prints: row <TAB> label <TAB> command. Re-run each command at Phase 0 start and
compare its output with the text quoted in the cell; relabel a row that differs "documented".
"""
import re
import sys
from html.parser import HTMLParser

LABEL = re.compile(r'(?<!un)(?<!not )(?<![“"\'])\b(verified|in use)\b(?![”"\'])', re.I)
DATE = re.compile(r'\b20\d\d-\d\d-\d\d\b')
SKIP_TAGS = ('script', 'style')


class Cell:
    def __init__(self):
        self.text = []
        self.codes = []


class Page(HTMLParser):
    """Collects table rows as lists of cells; each cell keeps prose and <code> text apart."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.rows, self.row, self.cell, self.code, self.skip = [], None, None, None, 0

    def handle_starttag(self, tag, attrs):
        if tag in SKIP_TAGS:
            self.skip += 1
        elif tag == 'tr':
            self.row = []
        elif tag in ('td', 'th') and self.row is not None:
            self.cell = Cell()
            self.row.append(self.cell)
        elif tag == 'code' and self.cell is not None:
            self.code = []

    def handle_endtag(self, tag):
        if tag in SKIP_TAGS:
            self.skip = max(0, self.skip - 1)
        elif tag == 'code' and self.cell is not None and self.code is not None:
            self.cell.codes.append(''.join(self.code).strip())
            self.code = None
        elif tag in ('td', 'th'):
            self.cell = None
        elif tag == 'tr' and self.row is not None:
            self.rows.append(self.row)
            self.row = None

    def handle_data(self, data):
        if self.skip or self.cell is None:
            return
        (self.code if self.code is not None else self.cell.text).append(data)


def is_command(code):
    """A command is a code span of two or more words that starts with a program name.

    A path, a lone word, or an arrow line such as "a -> b" is output, not a command.
    """
    words = code.split()
    return len(words) > 1 and '->' not in words and bool(re.fullmatch(r'[A-Za-z][\w.-]*', words[0]))


def parse(html):
    page = Page()
    page.feed(html)
    page.close()
    return page.rows


def labelled(rows):
    """Yield (row name, label, prose, code spans) for each cell that carries a label."""
    for row in rows:
        name = ' '.join(''.join(row[0].text + row[0].codes).split()) if row else ''
        for cell in row[1:]:
            prose = ' '.join(''.join(cell.text).split())
            found = LABEL.search(prose)
            if found:
                yield name, found.group(1).lower(), prose, cell.codes


def gaps(rows):
    out = []
    for name, label, prose, codes in labelled(rows):
        why = []
        if not any(is_command(c) for c in codes):
            why.append('no quoted command')
        if not DATE.search(prose + ' ' + ' '.join(codes)):
            why.append('no date')
        if why:
            out.append((name, label, ' and '.join(why)))
    return out


def main(argv):
    args = [a for a in argv if not a.startswith('--')]
    flags = [a for a in argv if a.startswith('--')]
    if len(args) != 1 or any(f != '--list' for f in flags):
        print(__doc__.split('Run:')[1].split('Exit:')[0].strip(), file=sys.stderr)
        return 2
    try:
        with open(args[0], encoding='utf-8') as fh:
            rows = parse(fh.read())
    except OSError as e:
        print(f'research_evidence_check: {e}', file=sys.stderr)
        return 2
    if flags:
        for name, label, _, codes in labelled(rows):
            for code in filter(is_command, codes):
                print(f'{name}\t{label}\t{code}')
        return 0
    found = list(labelled(rows))
    bad = gaps(rows)
    for name, label, why in bad:
        print(f'GAP\t{name}\t{label}\t{why}')
    print(f'labelled cells: {len(found)}; with a command and a date: {len(found) - len(bad)}; gaps: {len(bad)}')
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
