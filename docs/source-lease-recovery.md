# Recover a source checkout lease

If a refresh reports a busy checkout, read the lease folder, owner PID and
status, and checkout path in the error. Keep those paths local. Older builds
show only the first 12 characters of the lease ID. For an older error, use the
full folder name from `~/.cache/agentbrew/source-checkout-leases/` and verify
which checkout it belongs to. Leave ambiguous matches in place.

1. If the owner is alive, let the refresh finish and retry. If the owner is
   unknown, keep the lease in place.
2. If the owner is dead, check that every Git process for this checkout has
   stopped, including helper processes from the interrupted run. A dead owner
   and an empty lock scan alone cannot prove the helpers stopped. Pause other
   tools that can write to this checkout during recovery.
3. Set `lease_id` to the full checkout ID and `checkout` to the checkout path
   from the error.

   ```bash
   agentbrew catalog release-stale "$lease_id" "$checkout" --confirm-git-stopped
   ```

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
