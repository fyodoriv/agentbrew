# Recover a source checkout lease

An explicit pull skips a checkout when its lease stays busy or Git termination
is uncertain. Other sources can deploy. Read the lease folder, owner PID and
status, and checkout path in the skipped-source line or refusal. Keep those
paths local. Older builds show only the first 12 characters of the lease ID.
For an older error, use the full folder name from `~/.cache/agentbrew/source-checkout-leases/` and verify
which checkout it belongs to. Leave ambiguous matches in place.

`agentbrew status` and `agentbrew status --json` show a warning for each
skipped source. A pull that verifies the source checkout clears its warning.
Skill sync keeps existing copies and links from a skipped checkout while
the warning is active.

1. If the owner is alive, let the refresh finish and retry. If the owner is
   unknown, keep the lease in place, unless its owner record is missing or empty
   (see below).
2. If the owner is dead, check that every Git process for this checkout has
   stopped, including helper processes from the interrupted run. A dead owner
   and an empty lock scan alone cannot prove the helpers stopped. Pause other
   tools that can write to this checkout during recovery.
3. Set `lease_id` to the full checkout ID and `checkout` to the checkout path
   from the source result.

   ```bash
   agentbrew catalog release-stale "$lease_id" "$checkout" --confirm-git-stopped
   ```

A full disk or a stop can leave a lease with no owner record, or an empty one.
No Git work started under such a lease. After one minute the same command
releases it.

The command checks the checkout ID, the owner's PID, and the checkout's Git
metadata for lock files. It refuses a live owner, an unreadable owner
record, a Git lock, or Git metadata it cannot verify. It releases one lease by
moving the directory beside its original location. The output names the
released lease and where it kept the record. Keep the owner record and its
token private.

Retry the same refresh after the command reports a release. If recovery itself
was interrupted, keep the lease and any recovery directory in place while you
verify their state. Leave Git lock files in place and seek help if you cannot
verify whether work is still active.
