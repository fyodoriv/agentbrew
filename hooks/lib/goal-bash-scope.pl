# Git evidence for goal-judges-before-stop. Never interpret a Bash command.
# start: remember the initial checkout and its already dirty files.
# prompt: freeze HEAD for additional judged trees, before later commits.
# check: compare recorded trees to those commits and account for pulls. Changes in incidental
# Bash directories are advisory because a working directory proves no write.
use strict;
use warnings;
use Cwd qw(abs_path);
use Digest::SHA qw(sha256_hex);
use Fcntl qw(S_ISLNK S_ISREG);
use File::Basename qw(dirname);
use JSON::PP qw(encode_json decode_json);
use Time::HiRes qw(lstat time);

my $start = time;

my ($mode, $file, $cwd, $judges) = @ARGV;
my $base = {};
if ($mode ne 'start' && -f $file) {
    open my $in, '<', $file or die $!;
    $base = decode_json(do { local $/; <$in> });
}

sub git {
    my ($root, @args) = @_;
    open my $fh, '-|', 'git', '-C', $root, @args or die $!;
    local $/;
    my $out = <$fh> // '';
    return close($fh) ? $out : undef;
}

sub tracked_changes {
    my ($root, @revs) = @_;
    my $names = git($root, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', @revs, '--');
    die "cannot read Git changes" unless defined $names;
    return split /\0/, $names;
}

sub changes {
    my ($root, $head) = @_;
    my @tracked;
    if (length $head) {
        @tracked = tracked_changes($root, $head);
    } else {
        my $cached = git($root, 'ls-files', '-z', '--cached');
        die "cannot read Git changes" unless defined $cached;
        @tracked = split /\0/, $cached;
    }
    my $new = git($root, 'ls-files', '-z', '--others', '--exclude-standard');
    die "cannot read Git changes" unless defined $new;
    # Keep tracked edits even if they sit under one of these directories.
    my @untracked = grep { !m{\A(?:rust/target|wt\.noindex)/} } split /\0/, $new;
    return (@tracked, @untracked);
}

# Use the worktree's HEAD reflog to separate pulls from other HEAD moves.
# A remote ref alone cannot prove a pull: a local commit can reach it too.
sub changes_after_pull {
    my ($root, $base_head) = @_;
    return unless length $base_head;
    my $current = git($root, 'rev-parse', '--verify', '-q', 'HEAD') // '';
    chomp $current;
    return if !$current || $current eq $base_head;
    my $log = git($root, 'reflog', 'show', '--format=%H%x09%gs', '-z', 'HEAD');
    return unless defined $log;
    my (@moves, $found, $pulled);
    for my $row (split /\0/, $log) {
        my ($head, $action) = split /\t/, $row, 2;
        if ($head eq $base_head) { $found = 1; last }
        my $pull = $action && $action =~ /\Apull(?: [^\n]*)?: Fast-forward\z/;
        $pulled ||= $pull;
        push @moves, [$head, $pull];
    }
    return unless $found && $pulled && $moves[0][0] eq $current;

    # Keep staged and unstaged edits, and the net committed delta between pulls.
    my %local = map { $_ => 1 } changes($root, $current);
    my ($from, $previous) = ($base_head, $base_head);
    for my $move (reverse @moves) {
        my ($head, $pull) = @$move;
        if ($pull) {
            $local{$_} = 1 for $from eq $previous ? () : tracked_changes($root, $from, $previous);
            $from = $head;
        }
        $previous = $head;
    }
    $local{$_} = 1 for $from eq $current ? () : tracked_changes($root, $from, $current);
    return [sort keys %local];
}

sub stamp {
    my @s = lstat($_[0]);
    return @s ? join(':', @s[1,2,7,9,10]) : 'missing';
}

sub content {
    my ($path) = @_;
    my @s = lstat($path);
    return unless @s;
    if (S_ISLNK($s[2])) {
        my $target = readlink $path;
        return defined $target ? 'link:' . sha256_hex($target) : undef;
    }
    return unless S_ISREG($s[2]);
    open my $fh, '<:raw', $path or return;
    my $hash = eval { Digest::SHA->new(256)->addfile($fh)->hexdigest };
    return defined $hash ? join(':', 'file', $s[2] & 0100, $hash) : undef;
}

sub unchanged {
    my ($path, $before) = @_;
    my $current_stamp = stamp($path);
    # Baselines from earlier versions store only the stamp.
    return $before eq $current_stamp unless ref $before;
    return 1 if $before->{stamp} eq $current_stamp;
    return unless defined $before->{content};
    my $current_content = content($path);
    return defined $current_content && $before->{content} eq $current_content;
}

my @paths = $mode eq 'start' ? () : <STDIN>;
chomp @paths;
my @covered = map { abs_path($_) // () } (@paths, dirname($file), $judges // ());
my (%roots, %seen);
for my $path ($cwd, @paths, split /\n/, $ENV{GOAL_BASH_DIRS} // '') {
    next unless defined $path && $path =~ m{^/} && -e $path;
    my $dir = -d $path ? $path : dirname($path);
    next if $seen{$dir}++;
    my $root = git($dir, 'rev-parse', '--show-toplevel') or next;
    chomp $root;
    $roots{$root} = 1;
}
# Roots added by this check have no baseline from goal start or judging.
my %recorded = map { $_ => 1 } keys %$base;
for my $root (sort keys %roots) {
    next if exists $base->{$root};
    my $head = git($root, 'rev-parse', '--verify', '-q', 'HEAD') // '';
    chomp $head;
    my %dirty;
    if ($mode eq 'start') {
        %dirty = map { $_ => { stamp => stamp("$root/$_"), content => scalar content("$root/$_") } }
            changes($root, $head);
    }
    $base->{$root} = { head => $head, dirty => \%dirty };
}
if ($mode ne 'check') {
    open my $out, '>', "$file.tmp.$$" or die $!;
    print $out encode_json($base);
    close $out && rename "$file.tmp.$$", $file or die $!;
    exit;
}

my (@omitted, @advisory, @scanned);
for my $root (sort keys %$base) {
    my $paths = $recorded{$root} ? \@omitted : \@advisory;
    next if @$paths == 10;
    next unless -d $root;
    next if grep { $root eq $_ || index("$root/", "$_/") == 0 } @covered;
    push @scanned, $root if $recorded{$root};
    my $entry = $base->{$root};
    die "invalid baseline" unless $entry->{head} =~ /\A[0-9a-f]*\z/;
    my $local = $recorded{$root} && changes_after_pull($root, $entry->{head});
    for my $name ($local ? @$local : changes($root, $entry->{head})) {
        my $path = "$root/$name";
        next if grep { $path eq $_ || index($path, "$_/") == 0 } @covered;
        next if exists $entry->{dirty}{$name} && unchanged($path, $entry->{dirty}{$name});
        $path =~ s/[[:cntrl:]]/?/g;
        push @$paths, $path;
        last if @$paths == 10;
    }
}
# Slow scans report omissions without holding Stop (#2192).
if (@omitted) {
    # Scheduler delays on a small tree must not weaken the scope check.
    if (time - $start > 0.300) {
        for my $root (@scanned) {
            my $files = git($root, 'ls-files', '-z', '--cached') // '';
            if (($files =~ tr/\0//) >= 10000) { print "slow\n"; last }
        }
    }
    print "$_\n" for @omitted;
}
print "advisory\t$_\n" for @advisory;
