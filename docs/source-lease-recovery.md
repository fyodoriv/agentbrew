# Source checkout lease needs verification

A busy checkout may still belong to an active refresh. An explicit pull waits
briefly, skips a checkout whose lease remains busy, and continues with other
sources. If a Git child times out and Agentbrew cannot verify its termination,
the current pull also skips that checkout and keeps its lease.

The final summary reports the checkout ID. It is the first 12 characters
of the directory name under `~/.cache/agentbrew/source-checkout-leases/`.

## Verify or clear a retained lease

1. Wait for any active refresh to finish, then retry `agentbrew sync --pull`.
   Each pull checks the lease directory again. If its owner released it, the
   new pull can acquire its own lease and verify the checkout before using it.
2. If the lease persists, pause scheduled sync jobs and stop other Agentbrew
   processes that might use the checkout. Use the reported checkout ID to
   locate exactly one matching lease directory. Leave it in place if the ID
   is ambiguous, the directory is a symlink, or you cannot establish ownership.
3. Verify independently that the lease owner and all related Git, SSH, hook,
   and helper processes have stopped. A missing owner PID or an old directory
   cannot establish this. Leave the lease in place if you cannot verify it.
   Keep the owner record and its token private.
4. After verification, move that one lease directory out of the lease root
   to a private backup location. Run `agentbrew sync --pull` before restarting
   scheduled jobs. Check the source result for any remaining checkout or
   origin problem.
