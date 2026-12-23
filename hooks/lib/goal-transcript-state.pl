# Remember the transcript location and reclaim state only after confirmed absence.
use strict;
use warnings;
use Errno qw(ENOENT);
use Fcntl qw(S_ISDIR);

my ($action, $state, $session, $transcript) = @ARGV;
exit 0 unless defined $session && $session =~ /\A[A-Za-z0-9_-]+\z/;

sub parent_dir {
  my ($path, $id) = @_;
  return unless defined $path && $path =~ m{\A(/.*)/\Q$id\E\.jsonl\z}s;
  return $1;
}

sub dir_identity {
  my ($dir) = @_;
  my @info = stat($dir);
  return unless @info && -d _ && -r $dir && -x $dir;
  return "$info[0]:$info[1]";
}

sub directory_stamp {
  my ($dir, @info) = @_;
  return unless @info && S_ISDIR($info[2]) && -r $dir && -x $dir;
  return join(':', @info[0, 1, 9, 10]);
}

sub absent_from_projects {
  my ($dir, $id) = @_;
  my ($root) = $dir =~ m{\A(/.*)/[^/]+\z}s;
  return unless defined $root;
  require Time::HiRes;
  my $root_stamp = directory_stamp($root, Time::HiRes::stat($root));
  return unless defined $root_stamp;
  opendir(my $projects, $root) or return;
  my %checked;
  while (1) {
    $! = 0;
    my $name = readdir($projects);
    if (!defined $name) {
      return if $!;
      last;
    }
    next if $name eq '.' || $name eq '..';
    my $project = "$root/$name";
    my @info = Time::HiRes::stat($project);
    return unless @info;
    next unless S_ISDIR($info[2]);
    my $stamp = directory_stamp($project, @info);
    return unless defined $stamp;
    return if lstat("$project/$id.jsonl") || $! != ENOENT;
    $checked{$project} = $stamp;
  }

  # A transcript can move from one directory to another during the scan.
  for my $project (keys %checked) {
    return unless (directory_stamp($project, Time::HiRes::stat($project)) // '') eq $checked{$project};
  }
  return (directory_stamp($root, Time::HiRes::stat($root)) // '') eq $root_stamp;
}

sub read_record {
  my ($file) = @_;
  return if -l $file || !-f $file;
  open(my $fh, '<:raw', $file) or return;
  local $/;
  return <$fh>;
}

if ($action eq 'remember') {
  my $dir = parent_dir($transcript, $session);
  exit 0 unless defined $dir;
  my $identity = dir_identity($dir);
  exit 0 unless defined $identity && lstat($transcript) && -f _ && -r $transcript;
  my $file = "$state/$session.transcript";
  my $record = "$identity\0$transcript";
  exit 0 if (read_record($file) // '') eq $record;
  require File::Temp;
  my ($fh, $tmp) = File::Temp::tempfile('goal-transcript-XXXXXX', DIR => $state);
  binmode $fh, ':raw';
  my $written = print {$fh} $record;
  close($fh) && $written && rename($tmp, $file) or unlink($tmp);
  exit 0;
}

exit 0 unless $action eq 'sweep';
opendir(my $dh, $state) or exit 0;
while (defined(my $entry = readdir($dh))) {
  next unless $entry =~ /\A([A-Za-z0-9_-]+)\.transcript\z/;
  my $id = $1;
  next if $id eq $session;
  my $file = "$state/$entry";
  my $record = read_record($file);
  next unless defined $record;
  my ($identity, $path) = split(/\0/, $record, 2);
  next unless defined $identity && $identity =~ /\A[0-9]+:[0-9]+\z/;
  my $dir = parent_dir($path, $id);
  next unless defined $dir && (dir_identity($dir) // '') eq $identity;

  # Most recorded transcripts still exist. Scan sibling projects only
  # after the original path is missing.
  next if lstat($path) || $! != ENOENT;
  next unless absent_from_projects($dir, $id);
  next unless (dir_identity($dir) // '') eq $identity && (read_record($file) // '') eq $record;
  my $removed = 1;
  for my $suffix (qw(pending contract.md retro.md answer.md stopblocks judgeblocks
                     judgewaits waitblocks paths owner.md gitbase canoncache rowscache panelcache)) {
    $removed = 0 unless unlink("$state/$id.$suffix") || $! == ENOENT;
  }
  unlink($file) if $removed;
}
