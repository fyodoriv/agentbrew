# Stuck-session watch precheck

An Orca automation can watch for stuck agent sessions every 30 minutes. A model
run for each of those times costs much, and most runs find nothing.
[`scripts/stuck-watch-precheck.mjs`](../scripts/stuck-watch-precheck.mjs) asks a
cheap question first: is there anything to look at?

## Set it up

```bash
orca automations edit <automation-id> \
  --precheck 'node ~/apps/tooling/agentbrew/scripts/stuck-watch-precheck.mjs; test $? -ne 10'
```

The script exits 10 to skip. `test $? -ne 10` turns every other result into a
run. A missing `node`, a crash, or an Orca error therefore runs the model.

## When the model runs

| Signal | Rule |
|---|---|
| Load | The 5-minute load is above 40. |
| Session | An agent says `working` and had no update for 15 minutes. If its own turn ended and it waits for background work, the limit is 60 minutes. |
| Worker | An unfinished worker is not live, or its workspace has no session with recent work. |
| Dashboard | `dotfiles-mac-dashboard check` fails. A machine without it skips this signal. |

A signal that did not change starts the model again only after 120 minutes. A
session that recovers and then stalls again is a new signal, so it runs at once.

## Check it

- `node scripts/stuck-watch-precheck.mjs --dry-run` prints the decision and its
  reason. It does not record the signals.
- State is in `~/.config/agentbrew/stuck-watch.json`. Delete it to run at the
  next time.
- **Run now** in Orca skips the precheck.

## Measure it

Count the runs of the last week, and the skipped ones (`skipped_precheck`):

```bash
orca automations runs --id <automation-id> --json | jq '[.result.runs[]
  | select(.scheduledFor > (now - 7 * 86400) * 1000) | .status]
  | group_by(.) | map({(.[0]): length}) | add'
```

The goal is 70% fewer model runs, with a stuck session still nudged. If the
precheck misses a stuck session twice, remove it
(`orca automations edit <automation-id> --precheck ""`) and set the watch to run
each hour.
