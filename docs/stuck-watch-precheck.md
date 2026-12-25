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
| Session | An agent says `working` and had no update for 15 minutes. Its state is missing or new to the script. |
| Worker | An unfinished worker is not live, has no session that the script can match, or its own session had no update for 15 minutes. |
| Dashboard | `dotfiles-mac-dashboard check` fails. A machine without it skips this signal. |

A session or worker that is `blocked` or `waiting` stays quiet on purpose: it
waits for a person, so a nudge cannot help.

A signal that did not change starts the model again only after 60 minutes. A
session that recovers and then stalls again is a new signal, so it runs at once.

## Check it

- `node scripts/stuck-watch-precheck.mjs --dry-run` prints the decision and its
  reason. It does not record the signals.
- State is in `~/.config/agentbrew/stuck-watch.json`. Delete it to run at the
  next time.
- **Run now** in Orca skips the precheck.

## Measure it

`orca automations runs` returns only the last 100 runs, about 2 days at one run
each 30 minutes. Count the skipped ones (`skipped_precheck`) among them:

```bash
orca automations runs --id <automation-id> --json | jq '[.result.runs[].status]
  | {runs: length, skipped: (map(select(. == "skipped_precheck")) | length)}'
```

The goal is that 70% or more of the last 100 runs are skipped, with a stuck
session still nudged. If the
precheck misses a stuck session twice, remove it
(`orca automations edit <automation-id> --precheck ""`) and set the watch to run
each hour.
