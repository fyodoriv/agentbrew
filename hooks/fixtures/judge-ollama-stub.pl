#!/usr/bin/perl
# Synthetic loopback Ollama stub for hook fixtures (#1389).
# Usage: judge-ollama-stub.pl <port-file> <count-file> <allow|block|slow> [reason]
# Serves POST /api/show and /api/chat until killed. Writes its ephemeral port once, appends
# the JSON body of each /api/chat call to <count-file>, and returns a recorded verdict.
use strict;
use warnings;
use IO::Socket::INET;
use JSON::PP qw(encode_json);

my ($port_file, $count_file, $mode, $reason) = @ARGV;
die "usage: judge-ollama-stub.pl <port-file> <count-file> <allow|block|slow> [reason]\n"
    if !$port_file || !$count_file || !$mode;

my $srv = IO::Socket::INET->new(LocalAddr => '127.0.0.1', LocalPort => 0, Listen => 8, ReuseAddr => 1) or die $!;
open my $pf, '>', $port_file or die $!;
print $pf $srv->sockport(), "\n";
close $pf;

$| = 1;
while (my $conn = $srv->accept()) {
    $conn->autoflush(1);
    my $raw = '';
    while ($raw !~ /\r?\n\r?\n/) {
        my $n = sysread($conn, my $chunk, 4096);
        last unless $n;
        $raw .= $chunk;
    }
    my ($headers, $body) = split /\r?\n\r?\n/, $raw, 2;
    $headers //= '';
    $body //= '';
    my ($len) = $headers =~ /Content-Length:\s*(\d+)/i;
    $len //= 0;
    while (length($body) < $len) {
        my $n = sysread($conn, my $chunk, $len - length($body));
        last unless $n;
        $body .= $chunk;
    }
    if ($headers =~ m{^POST /api/show\s}) {
        my $metadata = '{"model_info":{"general.architecture":"fixture"}}';
        print $conn "HTTP/1.1 200 OK\r\nContent-Length: " . length($metadata) . "\r\nConnection: close\r\n\r\n$metadata";
        close $conn;
        next;
    }
    if ($headers =~ m{^POST /api/chat\s}) {
        open my $cf, '>>', $count_file or die $!;
        print $cf "$body\n";
        close $cf;
    }

    if ($mode eq 'slow') {
        sleep 5;
        close $conn;
        next;
    }

    my $verdict = $mode eq 'block' ? 'BLOCK' : 'ALLOW';
    $reason //= $verdict eq 'BLOCK' ? 'recorded stub rejection' : 'recorded stub approval';
    my $payload = encode_json({
        message => {
            role => 'assistant',
            content => encode_json({ verdict => $verdict, reason => $reason }),
        },
    });
    print $conn "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: " . length($payload) . "\r\nConnection: close\r\n\r\n$payload";
    close $conn;
}
