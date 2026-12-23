#!/usr/bin/perl
# Cheap deterministic pre-filter for judge-plain-language-stop (#1389).
# Mirrors the ASD-STE100 thresholds in agent-artifact-evals/plain-language.cjs
# (25 words per description sentence, 4 sentences per prose paragraph).
# Reads prose on stdin. Prints a trigger reason and exits 0 when the local
# judge should run; exits 1 without output when the reply is already short
# and direct (or has too little prose to judge).
use strict;
use warnings;

my $text = '';
read STDIN, $text, 262144;
$text =~ s/\r\n/\n/g;
$text =~ s/\A---\n.*?\n---\n//s;
$text =~ s/```.*?```//gs;
$text =~ s/<!--.*?-->//gs;
$text =~ s{https?://\S+}{link}g;
$text =~ s/`[^`]*`/code/g;

my @paragraphs;
for my $block (split /\n\s*\n/, $text) {
    my @lines = grep { !/^\s*(?:#|\||<!--)/ } split /\n/, $block;
    my $joined = join ' ', @lines;
    $joined =~ s/^\s+|\s+$//g;
    push @paragraphs, $joined if length $joined;
}

my $max_sentence = 0;
for my $para (@paragraphs) {
    my $is_list = $para =~ /(?:^|\s)(?:[-*]|\d+\.)\s/;
    my @items = split /(?:^|\s)(?:[-*]|\d+\.)\s+/, $para;
    my $sentences = 0;
    for my $item (@items) {
        for my $sentence (split /(?<=[.!?])\s+(?=[A-Z"'])/, $item) {
            $sentence =~ s/^\s+|\s+$//g;
            next unless $sentence =~ /[A-Za-z]/;
            $sentences++;
            my $words = scalar(grep { length } split /\s+/, $sentence);
            $max_sentence = $words if $words > $max_sentence;
        }
    }
    if (!$is_list && $sentences > 4) {
        print "long-paragraph:$sentences\n";
        exit 0;
    }
}

if ($max_sentence > 25) {
    print "long-sentence:$max_sentence\n";
    exit 0;
}

exit 1;
