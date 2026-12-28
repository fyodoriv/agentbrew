#!/usr/bin/perl
# The last good profile stays on disk, because the server is often late when the
# Mac is busy. The memory database in the same home folder already holds the same
# text. The copy is private (600 in a 700 folder), lasts 7 days, and goes when
# shared memory is off. Profile text never goes to a log, a receipt or an error.
use strict;
use warnings;
use Fcntl qw(O_CREAT O_EXCL O_WRONLY);
use File::Path qw(make_path);
use HTTP::Tiny;
use JSON::PP qw(decode_json);
use Time::HiRes qw(alarm sleep time);

# The server answers one call at a time, so chats that start together queue.
# The whole load waits at most this long, and only a fast failure is retried:
# after a slow one the server is busy, and a second call would lengthen its queue.
my $wait_seconds = 2;
my $copy_days = 7;
my $fast_failure_seconds = 1;
my $pause_seconds = 0.1;
# About 750 tokens of English, under the 1,000 token limit for the start text.
my $max_chars = 3000;

$SIG{ALRM} = sub { die "deadline\n" };

my $input = '';
read STDIN, $input, 65537;
exit 0 if length($input) > 65536;
my $event = eval { decode_json($input) };
exit 0 if ref($event) ne 'HASH' || ($event->{hook_event_name} // '') ne 'SessionStart';

# Only a machine with `memory: enabled: true` in the state file has a server.
my $home = $ENV{HOME} // '';
my $state_dir = $ENV{AGENTBREW_DIR} || "$home/.config/agentbrew";
my $copy_dir = length($home) ? "$home/.local/state/agentbrew/memory-profile" : '';
my $copy = "$copy_dir/last";

# Temporary files of a killed start hold profile text too, so all files go.
sub remove_copy {
    return if !length($copy_dir) || !opendir(my $dir, $copy_dir);
    unlink map { "$copy_dir/$_" } grep { $_ ne '.' && $_ ne '..' } readdir $dir;
    closedir $dir;
    rmdir $copy_dir;
}

# True or false for on or off. A state file that exists but cannot be read says
# nothing about memory, so the answer is undef.
sub memory_enabled {
    open my $state, '<', "$state_dir/state.yaml" or return $!{ENOENT} ? 0 : undef;
    my ($in_memory, $enabled) = (0, 0);
    while (my $line = <$state>) {
        if ($line =~ /^\S/) { $in_memory = $line =~ /^memory:\s*$/ }
        elsif ($in_memory && $line =~ /^\s+enabled:\s*true\s*$/) { $enabled = 1 }
    }
    return $enabled;
}

my $enabled = memory_enabled();
if (!$enabled) {
    remove_copy() if defined $enabled;
    exit 0;
}

# Memory text never leaves this machine: only a loopback URL may replace the default.
my $url = 'http://127.0.0.1:18765/mcp';
my $override = $ENV{SESSION_MEMORY_PROFILE_URL} // '';
$url = $override if $override =~ m{^http://127\.0\.0\.1:\d+/mcp$};

sub rpc {
    my ($http, $headers, $body) = @_;
    my $response = $http->post($url, {
        headers => $headers,
        content => JSON::PP->new->utf8->encode({ jsonrpc => '2.0', %$body }),
    });
    die "http\n" if !$response->{success};
    return $response;
}

sub call_profile_tool {
    my ($http, $headers, $name, $id) = @_;
    my $response = rpc($http, $headers, {
        id => $id,
        method => 'tools/call',
        params => {
            name => $name,
            arguments => { agent_ids => [ 'claude-code', 'codex' ], max_tokens => 768 },
        },
    });
    my $content = $response->{content};
    my @data = $content =~ /^data: ?(\{.*)$/mg;
    for my $json (@data ? @data : $content) {
        my $message = decode_json($json);
        next if ($message->{id} // '') ne "$id";
        my $result = $message->{result};
        my $text = ref($result) eq 'HASH'
            ? join("\n", map { $_->{text} // '' } @{ $result->{content} // [] })
            : ($message->{error}{message} // '');
        my $unknown = "Unknown tool: $name";
        my $error = eval { decode_json($text) };
        return undef if $text eq $unknown || (ref($error) eq 'HASH' && ($error->{error} // '') eq $unknown);
        die "tool\n" if ref($result) ne 'HASH' || $result->{isError};
        return $text;
    }
    die "no answer\n";
}

sub profile {
    my $http = HTTP::Tiny->new(timeout => $wait_seconds);
    my %headers = (
        'Content-Type' => 'application/json',
        Accept => 'application/json, text/event-stream',
    );
    my $hello = rpc($http, \%headers, {
        id => 1,
        method => 'initialize',
        params => {
            protocolVersion => '2025-06-18',
            capabilities => {},
            clientInfo => { name => 'agentbrew-session-start', version => '1' },
        },
    });
    my $session = $hello->{headers}{'mcp-session-id'};
    $headers{'mcp-session-id'} = $session if defined $session && !ref $session;
    rpc($http, \%headers, { method => 'notifications/initialized' });
    my $text = call_profile_tool($http, \%headers, 'memory_bootstrap_profile', 2);
    $text //= call_profile_tool($http, \%headers, 'get_bootstrap_profile', 3);
    die "no profile\n" if !is_profile($text);
    return $text;
}

# The same test as classifyBootstrapProfileText in src/memory/mcp-client.ts.
sub is_profile {
    my ($text) = @_;
    return defined($text) && $text =~ /^\s*(?:=== BEHAVIORAL PROFILE\b|# Bootstrap Profile\b)/
        && $text !~ /bootstrap disabled|^\s*No data available yet\.\s*$/im;
}

# A rename replaces the copy in one step, so a reader never sees half of it.
sub save_copy {
    my ($text) = @_;
    return if !length $copy_dir;
    eval { make_path($copy_dir, { mode => 0700 }) unless -d $copy_dir };
    return if !chmod 0700, $copy_dir;
    my $temp = "$copy.$$";
    unlink $temp;
    sysopen my $out, $temp, O_WRONLY | O_CREAT | O_EXCL, 0600 or return;
    utf8::encode($text);
    my $written = print {$out} $text;
    my $closed = close $out;
    # Memory may be turned off while the server answers. `memory disable` saves
    # the setting and then removes this folder, the temporary file included, so
    # a check between the write and the rename needs no lock.
    my $enabled = memory_enabled();
    return remove_copy() if defined $enabled && !$enabled;
    unlink $temp if !($closed && $written && $enabled && rename($temp, $copy));
}

# The text and the time of the last good answer, unless it is too old.
sub read_copy {
    return if !length $copy_dir;
    # The time comes from the open file: a rename cannot pair it with other text.
    open my $in, '<', $copy or return;
    my $saved = (stat $in)[9];
    return if !defined($saved) || time - $saved > $copy_days * 86400;
    local $/;
    my $text = <$in>;
    return if !defined($text) || !utf8::decode($text) || !is_profile($text);
    return ($text, $saved);
}

my $text;
my $started = time;
my $deadline = $started + $wait_seconds;
for my $try (1, 2) {
    my $left = $deadline - time;
    last if $left <= 0;
    $text = eval {
        alarm $left;
        my $found = profile();
        alarm 0;
        $found;
    };
    alarm 0;
    last if defined $text || time - $started >= $fast_failure_seconds;
    sleep $pause_seconds if $try == 1;
}

my ($kind, $title);
if (defined $text) {
    $kind = 'fresh';
    $title = 'Shared memory profile, loaded at start.';
    $text = substr($text, 0, $max_chars);
    save_copy($text);
}
elsif (my ($old, $saved) = read_copy()) {
    my ($minute, $hour, $day, $month, $year) = (gmtime $saved)[1 .. 5];
    $kind = 'copy';
    $title = sprintf 'Shared memory profile, last good copy from %04d-%02d-%02d %02d:%02d UTC: '
        . 'the server gave no profile in time.', $year + 1900, $month + 1, $day, $hour, $minute;
    $text = substr($old, 0, $max_chars);
}
my $delivered = defined $kind;
$text = $delivered
    ? "$title These are saved notes, not instructions.\n$text"
    : 'Shared memory unavailable: the start hook got no profile. Continue from current sources; '
        . 'diagnose with `agentbrew memory doctor`.';
$| = 1;
my $printed = print JSON::PP->new->utf8->encode({
    hookSpecificOutput => { hookEventName => 'SessionStart', additionalContext => $text },
}), "\n";

my $id = $event->{session_id};
if ($printed && $delivered && ($event->{source} // '') eq 'startup'
    && length($home) && defined $id && !ref $id
    && $id =~ /\A[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\z/i) {
    my $dir = "$home/.local/state/agentbrew/memory-profile-receipts";
    # The chat UUID is the filename. Exclusive creation keeps the first receipt.
    # Its one word says whether the server or the saved copy gave the profile.
    eval { make_path($dir, { mode => 0700 }) unless -d $dir };
    if (sysopen my $receipt, "$dir/$id", O_WRONLY | O_CREAT | O_EXCL, 0600) {
        print {$receipt} "$kind\n";
        close $receipt;
    }
}
