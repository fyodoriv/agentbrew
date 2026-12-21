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
my $skill_limits = @ARGV && $ARGV[0] eq '--skill-limits';
my $suite = @ARGV && $ARGV[0] eq '--suite';
# PR hooks need the original quoted arguments and the stdin body separately.
# Keep offsets in the input so example flags never enter the argument scan.
my $gh = @ARGV && $ARGV[0] =~ /\A--gh-(?:command|body)\z/;
my ($start, $command, $body) = (0, '');
my $out = '';
sub quoted {
  my ($word, $empty) = @_;
  return '-' if $gh && $word eq '-';
  if ($skill_limits) {
    return $word if $word =~ /\A--watch(?:=[\w.-]+)?\z/;
    if ($empty eq '""') {
      my @vars = $word =~ /(?<!\\)(\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*))/g;
      push @vars, '$AGENTBREW_SECRET' if $word =~ /(?<!\\)\$\(\s*gh\s+auth\s+token\s*\)/;
      return join(' ', @vars) if @vars;
    }
  }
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

# Match flags only in the command that owns this redirect. The flag may
# come after <<EOF, so wait until the whole line has been scanned.
sub pr_heredoc {
  my ($offset) = @_;
  my ($before) = substr($out, 0, $offset) =~ /([^;&|()\n]*)\z/;
  my ($after) = substr($out, $offset) =~ /\A([^;&|()\n]*)/;
  my $call = $before . $after;
  my $gflag = qr/(?:-R=?\s*[^\s;&|()]+|--[A-Za-z][A-Za-z-]*(?:=[^\s;&|()]+|\s+[^\s;&|()]+)?)/;
  return 0 unless $call =~ /\bgh(?:\s+$gflag)*\s+pr(?:\s+$gflag)*\s+(?:create|edit)\b/;
  return $call =~ /\s(?:--body-file(?:=|\s+)|-F\s*)-(?=\s|<|$)/;
}

my @pending;    # [delimiter, strip_tabs, code offset, inline cat]
my $inline_cat = 0;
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
    # The existing --body "$(cat <<EOF ...)" form also carries PR text.
    if ($gh && $out =~ /\s--body(?:=|\s+)\z/ && substr($s, $i) =~ /\A"\$\(cat[ \t]+(?=<<[^<])/) {
      $i += length $&;
      $inline_cat = 1;
      next;
    }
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
    push @pending, [$delim, $strip, length($out), $inline_cat];
    $inline_cat = 0;
    $out .= '<<';
    $i += length $&;
    next;
  }

  if ($c eq "\n" && @pending) {
    $out .= "\n";
    $i++;
    $command .= substr($s, $start, $i - $start) if $gh;
    for my $h (@pending) {
      my ($delim, $strip, $offset, $cat) = @$h;
      my $stdin = $cat || ($gh && pr_heredoc($offset));
      $body = '' if $stdin;
      while ($i < $n) {
        my $nl = index($s, "\n", $i);
        my $line = $nl < 0 ? substr($s, $i) : substr($s, $i, $nl - $i);
        $i = $nl < 0 ? $n : $nl + 1;
        $line =~ s/\A\t+// if $strip;
        last if $line eq $delim;
        $body .= "$line\n" if $stdin;
      }
      $i += 2 if $cat && substr($s, $i, 2) eq ')"';
    }
    $start = $i;
    @pending = ();
    next;
  }

  $out .= $c;
  $i++;
}

if ($gh) {
  if ($ARGV[0] eq '--gh-body') {
    exit 1 unless defined $body;
    print $body;
  } else {
    print $command, substr($s, $start);
  }
} elsif (@ARGV && $ARGV[0] eq '--sleep-loop-signal') {
  # Same command-position heuristic as poll-loop-hint, not a shell grammar.
  # A `sleep` counts only while a loop is open: each loop keyword opens one
  # and each `done` closes the newest, so a sleep after the loop ends is not
  # a sleep loop.
  $out =~ s/\n/;/g;
  my $position = qr/(?:^|[;&|({]|\s(?:do|then|else))\s*/;
  my @open;
  my $signal = 'not-observed-v1';
  while ($out =~ /${position}(?:(until|while|for)\s|(done)(?=[\s;&|)<>]|$)|(sleep)(?=\s|;|$))/g) {
    if (defined $1) { push @open, $1; }
    elsif (defined $2) { pop @open; }
    elsif (grep { $_ ne 'for' } @open) { $signal = 'until-while-sleep-v1'; last; }
    elsif (@open) { $signal = 'for-sleep-v1'; }
  }
  print $signal;
} else {
  print $out;
}
