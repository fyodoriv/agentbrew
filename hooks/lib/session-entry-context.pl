#!/usr/bin/perl
# State belongs to this hook invocation. No persistent state is created.
use strict;
use warnings;
use Cwd qw(abs_path getcwd);
use Encode qw(decode FB_QUIET);
use File::Basename qw(dirname);
use File::Temp qw(tempfile);
use JSON::PP qw(decode_json);
use Time::HiRes qw(alarm);

# The startup deadline is 0.75 s. Test fixtures may lengthen it with
# SESSION_ENTRY_CONTEXT_DEADLINE_SECONDS (a number from 0 up to 30). Any other
# value keeps the default. The adapter passes this one variable through.
my $deadline = 0.75;
my $override = $ENV{SESSION_ENTRY_CONTEXT_DEADLINE_SECONDS} // '';
$deadline = $override + 0 if $override =~ /^\d+(?:\.\d+)?$/ && $override > 0 && $override <= 30;

my $helper_pid;
$SIG{ALRM} = sub {
    kill 'KILL', -$helper_pid if defined $helper_pid;
    exit 0;
};
alarm $deadline;

my $input = '';
read STDIN, $input, 65537;
exit 0 if length($input) > 65536;
my $event = eval { decode_json($input) };
exit 0 if $@ || ref($event) ne 'HASH';
exit 0 if ref($event->{hook_event_name}) || ($event->{hook_event_name} // '') ne 'SessionStart';
my $cwd = $event->{cwd} // getcwd();
exit 0 if !defined($cwd) || ref($cwd) || index($cwd, "\0") >= 0 || !-d $cwd;
my $root = abs_path($cwd);
exit 0 if !defined $root;
while (!-e "$root/.git") {
    my $parent = dirname($root);
    exit 0 if $parent eq $root;
    $root = $parent;
}

my $home = $ENV{HOME};
exit 0 if !defined($home) || $home eq '';
my $helper = "$home/.config/agentbrew/scripts/load-project-context.sh";
exit 0 if !-f $helper;
my $tool_path = '/usr/bin:/bin';
for my $git (
    '/Library/Developer/CommandLineTools/usr/bin/git',
    '/Applications/Xcode.app/Contents/Developer/usr/bin/git'
) {
    if (-x $git) {
        $tool_path = dirname($git) . ':' . $tool_path;
        last;
    }
}

# The capture file is unlinked on creation and closed when this invocation ends.
my ($capture, $capture_path) = tempfile(UNLINK => 1);
unlink $capture_path;
$helper_pid = fork();
exit 0 if !defined $helper_pid;
if ($helper_pid == 0) {
    setpgrp(0, 0) or exit 1;
    %ENV = (
        HOME => $home,
        PATH => $tool_path,
        GIT_CONFIG_GLOBAL => '/dev/null',
        GIT_CONFIG_NOSYSTEM => '1',
        GIT_OPTIONAL_LOCKS => '0',
    );
    chdir $root or exit 1;
    open STDIN, '<', '/dev/null' or exit 1;
    open STDOUT, '>&', $capture or exit 1;
    open STDERR, '>', '/dev/null' or exit 1;
    exec '/bin/bash', $helper, $root;
    exit 1;
}
waitpid($helper_pid, 0);
my $status = $?;
kill 'KILL', -$helper_pid;
exit 0 if $status != 0;
seek $capture, 0, 0;
my $listing = '';
# If capture stopped inside an entry, discard it before decoding.
read $capture, $listing, 2049;
$listing =~ s/[^\n]*\z// if length($listing) > 2048;
$listing = decode('UTF-8', $listing, FB_QUIET);
$listing =~ s/\Aload-project-context \@ [^\n]*\n//;
exit 0 unless $listing =~ /\S/;

# Codex cuts rules over project_doc_max_bytes and says nothing. Sizes only:
# `agentbrew measure context` and usage gap G26 hold the full count.
sub rules_warning {
    my $limit = 32768;
    if (open my $config, '<', "$home/.codex/config.toml") {
        while (my $line = <$config>) {
            last if $line =~ /^\s*\[/;
            if ($line =~ /^\s*project_doc_max_bytes\s*=\s*([0-9_]+)/) {
                ($limit = $1) =~ tr/_//d;
                last;
            }
        }
    }
    return '' if $limit == 0;
    my $size = sub {
        for my $name ('AGENTS.override.md', 'AGENTS.md') {
            return -s _ if -f "$_[0]/$name" && -s _;
        }
        return 0;
    };
    # Codex reads one file per folder, from the repo root down to the chat.
    my $project = 0;
    for (my $dir = abs_path($cwd); ; $dir = dirname($dir)) {
        $project += $size->($dir);
        last if $dir eq $root;
    }
    my $global = $size->("$home/.codex");
    # 23 bytes is the separator that Codex puts between the two.
    my $both = $project + $global + ($global && $project ? 23 : 0);
    return '' if $both <= $limit;
    my ($whose, $bytes) = $project > $limit ? ("this repo's", $project) : ("global plus this repo's", $both);
    return "Codex reads only $limit bytes of rules; $whose are $bytes. "
        . 'Move details to docs and keep AGENTS.md under 10,000 bytes.';
}

# The helper puts its reading rules after a blank line. Reserve them up
# front so they survive even when the capture did not reach that line.
my $text = q{Use memory_search before decisions. Reminder only.
At repo root run bash ~/.config/agentbrew/scripts/load-project-context.sh. Read all listed files. Over 500 lines: TOC, first/last 100 lines and needed sections. Directories: index or first 3 files. Follow Markdown links and @imports to depth 2.};
# The size line is extra: it takes no room from the document list.
my $room = 384;
my $warning = rules_warning();
if ($warning ne '') {
    $text .= "\n$warning";
    $room += 1 + length($warning);
}
for my $entry (split /\n/, $listing) {
    last if $entry =~ /^\s*$/;
    last if length($text) + 1 + length($entry) > $room;
    $text .= "\n$entry";
}
my $output = JSON::PP->new->utf8->encode({
    hookSpecificOutput => {
        hookEventName => 'SessionStart',
        additionalContext => $text,
    },
});
print "$output\n" if length($output) + 1 <= 2048;
