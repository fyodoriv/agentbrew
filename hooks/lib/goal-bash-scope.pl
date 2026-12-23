# Git evidence for goal-judges-before-stop. Never interpret a Bash command.
# start: remember the initial checkout and its already dirty files.
# prompt: freeze HEAD for additional judged trees, before later commits.
# check: compare recorded trees to those commits. Git changes in incidental
# Bash directories are advisory because a working directory proves no write.
use strict;
use warnings;
use Cwd qw(abs_path);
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

sub changes {
    my ($root, $head) = @_;
    my $tracked = length $head
        ? git($root, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', $head, '--')
        : git($root, 'ls-files', '-z', '--cached');
    my $new = git($root, 'ls-files', '-z', '--others', '--exclude-standard');
    die "cannot read Git changes" unless defined $tracked && defined $new;
    # Keep tracked edits even if they sit under one of these directories.
    my @untracked = grep { !m{\A(?:rust/target|wt\.noindex)/} } split /\0/, $new;
    return (split(/\0/, $tracked), @untracked);
}

# A dirty path is exempt only while its original file is unchanged.
sub stamp {
    my @s = lstat($_[0]);
    return @s ? join(':', @s[1,2,7,9,10]) : 'missing';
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
        %dirty = map { $_ => stamp("$root/$_") } changes($root, $head);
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
    for my $name (changes($root, $entry->{head})) {
        my $path = "$root/$name";
        next if grep { $path eq $_ || index($path, "$_/") == 0 } @covered;
        next if exists $entry->{dirty}{$name} && $entry->{dirty}{$name} eq stamp($path);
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
