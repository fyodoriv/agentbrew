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

# The refusal check has a time limit: SIGALRM ends it, and the hook then
# lets the call pass.
alarm 2 if @ARGV && $ARGV[0] =~ /\A--sleep-(?:seconds|bound)\z/;
# --sleep-bound is an upper limit: a count or pause the text does not show is `unbounded`.
my $bound = @ARGV && $ARGV[0] eq '--sleep-bound';

local $/;
my $s = <STDIN>;
$s = '' unless defined $s;

# --mask-data: the command with the data strings emptied, for
# gh_in_command_position. A text it cannot read fails, and the caller then
# keeps the command as it is.
if (@ARGV && $ARGV[0] eq '--mask-data') {
  # A pipe into a shell can run what a search prints.
  if ($s =~ /\|&?\s*(?:(?:\S*\/)?(?:ba|z|da|k)?sh|xargs|source)\b/) { print $s; exit 0; }
  pos($s) = 0;
  print mask_code('', 0);
  exit 0;
}

# True when a quoted string that starts now is data, not code: a search
# pattern, a commit message or a gh title or body. $start is the part of the
# word before the quote, such as `--body=`.
sub is_data {
  my ($start, @words) = @_;
  shift @words while @words && $words[0] =~ /\A[A-Za-z_]\w*=/;
  my $program = @words ? $words[0] : '';
  $program =~ s{\A.*/}{};
  return 1 if @words && $program =~ /\A(?:rg|grep|egrep|fgrep)\z/;
  my $flag = $start eq '' && @words ? $words[-1] : $start;
  my $joined = $start ne '';
  if ($program eq 'git') {
    return 0 unless grep { /\A(?:commit|tag|notes|merge|stash)\z/ } @words;
    return $flag =~ ($joined ? qr/\A(?:--message=|-[A-Za-z]*m)\z/ : qr/\A(?:--message|-[A-Za-z]*m)\z/);
  }
  if ($program eq 'gh') {
    return 1 if $start =~ /\A(?:body|title)=\z/;
    return $flag =~ ($joined ? qr/\A(?:--(?:body|title|notes)=|-[bt])\z/ : qr/\A(?:--body|--title|--notes|-[bt])\z/);
  }
  return 0;
}

# Scans code from pos($s) up to $close (')', '`' or '' for the end). Inside a
# substitution ($depth > 0) heredocs go away with their bodies.
sub mask_code {
  my ($close, $depth) = @_;
  my ($out, $word, $parens, @words, @heredocs) = ('', undef, 0);
  my $end_word = sub { push @words, $word if defined $word; $word = undef; };
  while (pos($s) < length $s) {
    if (@heredocs && $s =~ /\G\n/gc) {
      $out .= "\n";
      for my $h (@heredocs) {
        my ($delim, $strip) = @$h;
        while ($s =~ /\G([^\n]*)(\n|\z)/gc) {
          my ($line, $nl) = ($1, $2);
          $out .= "$line$nl" unless $depth;
          $line =~ s/\A\t+// if $strip;
          last if $line eq $delim || $nl eq '';
        }
      }
      @heredocs = ();
      $end_word->();
      @words = ();
    } elsif ($close eq ')' && !$parens && $s =~ /\G\)/gc) {
      return $out;
    } elsif ($close eq '`' && $s =~ /\G`/gc) {
      return $out;
    } elsif ($s =~ /\G(\\.)/gcs) {
      $out .= $1;
      $word .= $1 unless $1 eq "\\\n";
    } elsif ($s =~ /\G(\$?'(?:(?<=\$')(?:[^'\\]|\\.)*|[^']*)')/gc) {
      my $quoted = $1;
      $out .= is_data($word // '', @words) ? "''" : $quoted;
      $word .= 'Q';
    } elsif ($s =~ /\G"/gc) {
      my $from = pos($s) - 1;
      my @code;
      while (1) {
        next if $s =~ /\G(?:[^"\\\$`]+|\\.)/gcs;
        last if $s =~ /\G"/gc;
        if ($s =~ /\G\$\(/gc) { push @code, mask_code(')', $depth + 1); next; }
        if ($s =~ /\G`/gc) { push @code, mask_code('`', $depth + 1); next; }
        next if $s =~ /\G\$/gc;
        die "unclosed quote\n";
      }
      $out .= is_data($word // '', @words)
        ? '""' . join('', map { "\$($_)" } @code)
        : substr($s, $from, pos($s) - $from);
      $word .= 'Q';
    } elsif (!defined($word) && $s =~ /\G(#[^\n]*)/gc) {
      $out .= $1;
    } elsif ($s =~ /\G<<</gc) {
      $out .= '<<<';
      $end_word->();
    } elsif ($s =~ /\G(<<(-?)[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([A-Za-z_0-9]+)))/gc) {
      push @heredocs, [$3 // $4 // $5, $2 eq '-'];
      $out .= $1 unless $depth;
      $end_word->();
    } elsif ($s =~ /\G(\$\(|`)/gc) {
      my $open = $1;
      my $shut = $open eq '`' ? '`' : ')';
      $out .= $open . mask_code($shut, $depth + 1) . $shut;
      $word .= 'S';
    } elsif ($s =~ /\G([;&|()\n])/gc) {
      my $c = $1;
      $parens++ if $c eq '(';
      $parens-- if $c eq ')';
      $out .= $c;
      $end_word->();
      @words = ();
    } elsif ($s =~ /\G([ \t\r]+)/gc) {
      $out .= $1;
      $end_word->();
    } else {
      $s =~ /\G(.)/gcs;
      $out .= $1;
      $word .= $1;
    }
  }
  die "unclosed substitution\n" if $close ne '';
  return $out;
}

# A quoted nextest option is still an argument, even when it disables fail-fast.
# Keep single option words and limit values, never whole quoted descriptions.
my $skill_limits = @ARGV && $ARGV[0] eq '--skill-limits';
my $suite = @ARGV && $ARGV[0] eq '--suite';
my $watcher = @ARGV && $ARGV[0] eq '--watcher-limit';
my $watcher_name = $watcher ? $ARGV[2] : '';
my $shell_path = qr{(?:[^/\s]*/)*(?:bash|sh)};
my $watcher_path = qr{(?:[\w./~\$\{\} -]*/)?\Q$watcher_name\E};
# PR hooks need the original quoted arguments and the stdin body separately.
# Keep offsets in the input so example flags never enter the argument scan.
my $gh_file = @ARGV && $ARGV[0] eq '--gh-file-body';
my $gh = $gh_file || (@ARGV && $ARGV[0] =~ /\A--gh-(?:command|body)\z/);
my %file_heredocs;    # shell command offset => heredoc text
my ($start, $command, $body) = (0, '');
my $out = '';
sub quoted {
  my ($word, $empty) = @_;
  # Keep literal filename words opaque to the command and flag scans.
  return '"' . unpack('H*', $word) . '"' if $gh_file && $word =~ /\A[\w.\/+ -]+\z/;
  return '-' if $gh && $word eq '-';
  if ($skill_limits) {
    return $word if $word =~ /\A--watch(?:=[\w.-]+)?\z/;
    if ($empty eq '""') {
      my @vars = $word =~ /(?<!\\)(\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*))/g;
      push @vars, '$AGENTBREW_SECRET' if $word =~ /(?<!\\)\$\(\s*gh\s+auth\s+token\s*\)/;
      return join(' ', @vars) if @vars;
    }
  }
  if ($watcher) {
    return $watcher_name if $word =~ /\A$watcher_path\z/;
    return $word if $word =~ m{\A(?:$shell_path|--timeout(?:=\d+)?|--repo|--interval|--help|-h|\d+[smh]?)\z};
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
  my $tail = substr($out, $offset);
  my ($after) = $tail =~ /\A([^;&|()\n]*)/;
  my $call = $before . $after;
  # A bare cat passes this literal heredoc directly to gh. Other pipes may
  # change the text, so only inspect the stdin of the immediate receiver.
  if ($call =~ /\A[ \t]*cat[ \t]*<<[ \t]*\z/ &&
      substr($tail, length $after) =~ /\A\|([ \t]*(?:[A-Za-z_]\w*=\S+[ \t]+)*(?:command[ \t]+)?gh[ \t]+[^;&|()\n]*)/) {
    $call = $1;
  }
  my $gflag = qr/(?:-R=?\s*[^\s;&|()]+|--[A-Za-z][A-Za-z-]*(?:=[^\s;&|()]+|\s+[^\s;&|()]+)?)/;
  return 0 unless $call =~ /\bgh(?:\s+$gflag)*\s+pr(?:\s+$gflag)*\s+(?:create|edit)\b/;
  return $call =~ /\s(?:--body-file(?:=|\s+)|-F\s*)-(?=\s|<|$)/;
}

# Find a literal cat write before the PR command that reads that file.
# The scan uses shell code with quotes masked and heredoc bodies removed.
sub pr_file_heredoc {
  my ($cwd) = @_;
  require File::Spec;
  my $path = qr/(?:"([0-9a-f]+)"|([\w.\/+-]+))/;
  my %writes;
  while ($out =~ /([^;&|()\n]+)(?=(&&|[;&|()\n]|\z))/g) {
    my ($call, $separator, $offset) = ($1, $2, $-[1]);
    if ($call =~ /\A\s*cat\s*(?:<<\s*>\s*$path|>\s*$path\s*<<)\s*\z/) {
      my $file = defined($1) ? pack('H*', $1) : $2;
      $file //= defined($3) ? pack('H*', $3) : $4;
      next unless $separator eq '&&' || $separator =~ /\A[;\n]?\z/;
      my $redirect = $offset + index($call, '<<');
      next unless exists $file_heredocs{$redirect};
      $writes{File::Spec->rel2abs($file, $cwd)} = $file_heredocs{$redirect};
    } elsif ($call =~ /\A\s*(?:cd|pushd|popd)(?=\s|\z)/) {
      %writes = ();
    } elsif ($call =~ /\A\s*(?:[A-Za-z_]\w*=\S+\s+)*gh\s+pr\s+(?:create|edit)(?=\s|\z)/
      && $call =~ /\s--body-file(?:=|\s+)$path(?=\s|<|>|\z)/) {
      my $file = defined($1) ? pack('H*', $1) : $2;
      return $writes{File::Spec->rel2abs($file, $cwd)};
    }
  }
  return undef;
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
      my $file_body = '';
      while ($i < $n) {
        my $nl = index($s, "\n", $i);
        my $line = $nl < 0 ? substr($s, $i) : substr($s, $i, $nl - $i);
        $i = $nl < 0 ? $n : $nl + 1;
        $line =~ s/\A\t+// if $strip;
        if ($line eq $delim) {
          $file_heredocs{$offset} = $file_body if $gh_file && !$cat;
          last;
        }
        $body .= "$line\n" if $stdin;
        $file_body .= "$line\n" if $gh_file;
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

# Scan each command separately so its limits cannot apply to a later watcher.
sub watcher_limit {
  my ($default) = @_;
  my ($elapsed, $pipeline, $longest) = (0, 0, 0);
  my %scale = ('' => 1, s => 1, m => 60, h => 3600);
  # Add successive waits. Pipeline stages run together, and a detached
  # list can overlap the next one. Keep the longest concurrent budget.
  # Redirections such as 2>&1 do not start a background job.
  CALL: for my $call (split /(&&|\|\||\|&|(?<![<>])&(?!>)|[;|()\n])/, $out) {
    next if $call eq '|' || $call eq '|&' || $call eq '(' || $call eq ')';
    if ($call =~ /\A(?:&&|\|\||[;&\n])\z/) {
      $elapsed += $pipeline;
      $pipeline = 0;
      $elapsed = 0 if $call eq '&';
      next;
    }
    my @args = grep { length } split /[ \t\r]+/, $call;
    my $outer;
    while (@args) {
      if ($args[0] =~ /\A(?:if|then|elif|else|while|until|do|[!{]|env|[A-Za-z_]\w*=.*)\z/) {
        shift @args;
      } elsif ($args[0] eq 'time') {
        shift @args;
        shift @args if ($args[0] // '') eq '-p';
      } elsif ($args[0] =~ m{\A(?:[^/\s]*/)*timeout\z}) {
        shift @args;
        while (($args[0] // '') =~ /\A-/) {
          my $option = shift @args;
          last if $option eq '--';
          if ($option =~ /\A(?:-k|-s|--kill-after|--signal)\z/) {
            next CALL unless defined shift @args;
          } else {
            next CALL unless $option =~ /\A(?:--foreground|--preserve-status|--verbose|-v|-[ks].+|--(?:kill-after|signal)=.+)\z/;
          }
        }
        my $duration = shift @args // '';
        if ($duration =~ /\A(\d+)([smh]?)\z/) {
          my $seconds = $1 * $scale{$2};
          $outer = $seconds if $seconds && (!defined($outer) || $seconds < $outer);
        }
      } else {
        last;
      }
    }
    if (($args[0] // '') =~ /\A$shell_path\z/) {
      shift @args;
      while (($args[0] // '') =~ /\A-/) {
        my $option = shift @args;
        last if $option eq '--';
        if ($option eq '-o' || $option eq '-O') {
          my $setting = shift @args;
          next CALL if !defined($setting) || $setting eq 'noexec';
        } else {
          # These forms do not run a script passed as the next argument.
          next CALL unless $option =~ /\A(?:-[A-Za-z]+|--noprofile|--norc|--posix)\z/;
          next CALL if $option =~ /\A-[^-]*[cns]/;
        }
      }
    }
    next unless (shift @args // '') =~ /\A$watcher_path\z/;
    my $inner = $default;
    while (@args) {
      my $arg = shift @args;
      last if $arg eq '--';
      next CALL if $arg eq '--help' || $arg eq '-h';
      if ($arg eq '--timeout' || $arg =~ /\A--timeout=(.*)\z/) {
        my $seconds = $arg eq '--timeout' ? shift @args : $1;
        $inner = defined($seconds) && $seconds =~ /\A\d+\z/ ? $seconds : $default;
      } elsif ($arg eq '--repo' || $arg eq '--interval') {
        next CALL unless defined shift @args;
      }
    }
    $inner = $outer if defined($outer) && $outer < $inner;
    $pipeline = $inner if $inner > $pipeline;
    $longest = $elapsed + $pipeline if $elapsed + $pipeline > $longest;
  }
  # Keep the result in the shell's integer range, even for very large inputs.
  return sprintf '%.0f', $longest > 9_000_000_000_000 ? 9_000_000_000_000 : $longest;
}

# The longest time the command can spend in `sleep`, in loops and outside
# them: whole seconds, or `unbounded` for a polling `until`/`while` loop or
# `sleep infinity`. A lone
# `&` prints `background`, so a detached watcher is never counted.
sub sleep_seconds {
  my $code = $out;
  $code =~ s/\n/;/g;
  return 'background' if ($code =~ s/&&|>&|<&|&>|\|&//gr) =~ /&/;
  my $position = qr/(?:^|[;&|({!]|(?<![\w-])(?:do|then|else)(?=\s))\s*/;
  # A `case` arm also starts a command after `)`. `done` cannot follow one.
  my $start = qr/(?:\)\s*|$position)/;
  my %scale = ('' => 1, s => 1, m => 60, h => 3600, d => 86400);
  my (@open, $total);
  my $guess = $bound ? 'unbounded' : 1;
  $total = 0;
  while ($code =~ /${position}(done)(?=[\s;&|)<>}]|$)|${start}(?:(until|while|for)(?![\w-])|sleep[ \t]+([^\s;&|()<>}]+))/g) {
    my ($done, $loop, $pause) = ($1, $2, $3);
    if (defined $done) { pop @open; next; }
    if (defined $loop) {
      my $head = substr($code, pos($code));
      # `while read` walks its input; it does not poll.
      push @open, $loop eq 'for' ? for_count($head)
        : $loop eq 'while' && $head =~ /\A\s+(?:[A-Za-z_]\w*=\S*\s+)*read\s/ ? $guess
        : 'unbounded';
      next;
    }
    return 'unbounded' if $pause eq 'infinity' || grep { $_ eq 'unbounded' } @open;
    unless ($pause =~ /\A(\d*\.?\d+)([smhd]?)\z/) {
      return 'unbounded' if $bound;
      next;
    }
    my $seconds = $1 * $scale{$2};
    $seconds *= $_ for @open;
    $total += $seconds;
  }
  # Stay in the shell's integer range.
  return sprintf '%.0f', $total > 9_000_000_000 ? 9_000_000_000 : $total;
}

# Iterations of the `for` header that starts $head. A list the text does not
# show, such as a variable or a glob, counts as one.
sub for_count {
  my ($head) = @_;
  my $guess = $bound ? 'unbounded' : 1;
  if ($head =~ /\A\s*\(\(/) {
    return 'unbounded' if $head =~ /\A\s*\(\(\s*;\s*;\s*\)\)/;
    # A literal positive step can shorten the count. Only trust it when
    # the body is a single sleep and cannot change the counter.
    if ($head =~ m{
      \A\s*\(\(\s*([A-Za-z_]\w*)\s*=\s*(0|[1-9]\d{0,8})\s*;
      \s*\1\s*(<=?)\s*([1-9]\d{0,8})\s*;
      \s*\1\s*\+=\s*([1-9]\d{0,8})\s*\)\)\s*;+\s*
      do[\s;]+sleep\s+\d+[smhd]?\s*;+\s*done(?=[\s;&|)]|\z)
    }x) {
      my ($from, $op, $to, $step) = ($2, $3, $4, $5);
      my $last = $op eq '<' ? $to - 1 : $to;
      return 1 + int(($last - $from) / $step) if $last >= $from;
    }
    return $guess unless $head =~ /\A\s*\(\(\s*\w+\s*=\s*(\d+)\s*;\s*\w+\s*(<=?)\s*(\d+)\s*;/;
    return range_count($1, $2 eq '<' ? $3 - 1 : $3);
  }
  return $guess unless $head =~ /\A\s+\w+\s+in\s+([^;]*)/;
  my $list = $1;
  return range_count($1, $2) if $list =~ /\A\{(\d+)\.\.(\d+)\}\s*\z/;
  if ($list =~ /\A(?:\$\(|`)\s*seq\s+(\d+)(?:\s+(\d+))?(?:\s+(\d+))?\s*[)`]\s*\z/) {
    return range_count(1, $1) unless defined $2;
    return range_count($1, $2) unless defined $3;
    return $2 ? int(range_count($1, $3) / $2) : 1;
  }
  return $guess if $list =~ /[\$`*?{]/;
  my @words = split ' ', $list;
  return scalar(@words) || 1;
}

sub range_count {
  my ($from, $to) = @_;
  return $to >= $from ? $to - $from + 1 : 1;
}

if ($gh) {
  if ($gh_file) {
    my $file_body = pr_file_heredoc($ARGV[1]);
    exit 1 unless defined $file_body;
    print $file_body;
  } elsif ($ARGV[0] eq '--gh-body') {
    exit 1 unless defined $body;
    print $body;
  } else {
    print $command, substr($s, $start);
  }
} elsif ($watcher) {
  print watcher_limit($ARGV[1]);
} elsif (@ARGV && $ARGV[0] =~ /\A--sleep-(?:seconds|bound)\z/) {
  print sleep_seconds();
} elsif (@ARGV && $ARGV[0] eq '--sleep-loop-signal') {
  # Same command-position heuristic as poll-loop-hint, not a shell grammar.
  # A `sleep` counts only while a loop is open: each loop keyword opens one
  # and each `done` closes the newest, so a sleep after the loop ends is not
  # a sleep loop.
  $out =~ s/\n/;/g;
  my $position = qr/(?:^|[;&|({]|\s(?:do|then|else))\s*/;
  my $start = qr/(?:\)\s*|$position)/;
  my @open;
  my $signal = 'not-observed-v1';
  while ($out =~ /${position}(done)(?=[\s;&|)<>]|$)|${start}(?:(until|while|for)\s|(sleep)(?=\s|;|$))/g) {
    if (defined $2) { push @open, $2; }
    elsif (defined $1) { pop @open; }
    elsif (grep { $_ ne 'for' } @open) { $signal = 'until-while-sleep-v1'; last; }
    elsif (@open) { $signal = 'for-sleep-v1'; }
  }
  print $signal;
} else {
  print $out;
}
