#!/usr/bin/perl
# agentbrew/hooks/lib/shell-code-only.pl
#
# Reads a shell command on stdin and prints only the parts the shell runs as
# code. Quoted strings become empty quotes, comments are dropped, and
# heredoc bodies are dropped. A hook can then match keywords such as
# `until` or `sleep` without firing on text inside `echo "..."` or a
# heredoc. It is a heuristic, not a shell parser: `$(...)` inside double
# quotes counts as text.
use strict;
use warnings;

local $/;
my $s = <STDIN>;
$s = '' unless defined $s;

# A quoted nextest option is still an argument, even when it disables fail-fast.
# Keep single option words and limit values, never whole quoted descriptions.
my $suite = @ARGV && $ARGV[0] eq '--suite';
my $out = '';
sub quoted {
  my ($word, $empty) = @_;
  return $empty unless $suite;
  return $empty unless $word =~ /\A(?:
    --(?:no-)?fail-fast | --nff | --profile(?:=\S*)? | -P\S* |
    (?:--max-fail=)?(?:all|[0-9]+(?::wait|:immediate)?) | --max-fail
  )\z/x;
  return $empty unless $out =~ m{(?:^|[\s/(])cargo[ \t]+nextest[ \t][^;&|\n]*\z};
  return '--profile=' if $word =~ /^--profile=/;
  return '-P' if $word =~ /^-P/;
  return $word;
}

my @pending;    # heredocs opened on the current line: [delimiter, strip_tabs]
my $n = length $s;
my $i = 0;

while ($i < $n) {
  my $c = substr($s, $i, 1);

  if ($c eq '\\') { $out .= ' '; $i += 2; next; }

  if ($c eq "'") {
    my $end = index($s, "'", $i + 1);
    $end = $n - 1 if $end < 0;
    $out .= quoted(substr($s, $i + 1, $end - $i - 1), "''");
    $i = $end + 1;
    next;
  }

  if ($c eq '"') {
    my $j = $i + 1;
    while ($j < $n) {
      my $d = substr($s, $j, 1);
      if ($d eq '\\') { $j += 2; next; }
      last if $d eq '"';
      $j++;
    }
    $out .= quoted(substr($s, $i + 1, $j - $i - 1), '""');
    $i = $j + 1;
    next;
  }

  if ($c eq '#' && ($i == 0 || substr($s, $i - 1, 1) =~ /[\s;&|(]/)) {
    my $nl = index($s, "\n", $i);
    $i = $nl < 0 ? $n : $nl;
    next;
  }

  if (substr($s, $i, 3) eq '<<<') { $out .= '<<<'; $i += 3; next; }

  if (substr($s, $i, 2) eq '<<'
    && substr($s, $i) =~ /\A<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([A-Za-z_0-9]+))/) {
    my $strip = $1 eq '-';
    my $delim = defined $2 ? $2 : defined $3 ? $3 : $4;
    push @pending, [$delim, $strip];
    $out .= '<<';
    $i += length $&;
    next;
  }

  if ($c eq "\n" && @pending) {
    $out .= "\n";
    $i++;
    for my $h (@pending) {
      my ($delim, $strip) = @$h;
      while ($i < $n) {
        my $nl = index($s, "\n", $i);
        my $line = $nl < 0 ? substr($s, $i) : substr($s, $i, $nl - $i);
        $i = $nl < 0 ? $n : $nl + 1;
        $line =~ s/\A\t+// if $strip;
        last if $line eq $delim;
      }
    }
    @pending = ();
    next;
  }

  $out .= $c;
  $i++;
}

if (@ARGV && $ARGV[0] eq '--sleep-loop-signal') {
  # Same command-position heuristic as poll-loop-hint, not a shell grammar.
  $out =~ s/\n/;/g;
  my $position = qr/(?:^|[;&|({]|\s(?:do|then|else))\s*/;
  if ($out =~ /${position}(?:until|while)\s.*${position}sleep(?:\s|;|$)/) {
    print 'until-while-sleep-v1';
  } elsif ($out =~ /${position}for\s.*${position}sleep(?:\s|;|$)/) {
    print 'for-sleep-v1';
  } else {
    print 'not-observed-v1';
  }
} else {
  print $out;
}
