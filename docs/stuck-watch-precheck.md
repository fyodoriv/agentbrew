# Stuck-session watch precheck and stuck list

Schedule the watch at least every 15 minutes to detect a silent chat within
30 minutes with the default 15-minute limit. A 30-minute schedule can take
nearly 45 minutes. A model
run for each of those times costs much, and most runs find nothing.
[`scripts/stuck-watch-precheck.mjs`](../scripts/stuck-watch-precheck.mjs) asks a
cheap question first: is there anything to look at?

## List the stuck agents

```bash
node ~/.config/agentbrew/scripts/stuck-watch-precheck.mjs --list
```

`agentbrew sync` installs the script there, so the command needs no git clone.
It prints what is stuck now. It reads only, and writes nothing.

| Stuck | Rule |
|---|---|
| Quiet | An agent says `working` and had no new output for 15 minutes, or 180 minutes with a working child. The row says when a background task still runs. |
| Finished PR | The PR of the workspace is merged or closed, and the agent is `waiting` or `blocked`, or is not `working` and says that it waits for a PR, CI, checks, review or merge. |
| Blocked | The agent's last message names `BLOCKED <repo>#<number>`. |
| Queued | A check waited in the `heavy-run` queue for 60 minutes or more. |

The watch and list use the same limits. Both working thresholds accept 1 to
1380 minutes. This leaves an hour for another scan before the session falls
outside the one-day search window. Invalid values use the defaults. Set the background limit with
`agentbrew config set stuckBackgroundMinutes <minutes>`.
Change other thresholds with `agentbrew config set stuckWorkingMinutes <minutes>` or
`agentbrew config set stuckQueuedMinutes <minutes>`.

An agent with no update for more than 7 days is left out, and a note says how
many. Change the limit with `agentbrew config set stuckMaxAgeDays <days>`.

If `heavy-run --status` has a format that the script does not know, a note says
that heavy checks were not checked, and the list exits 1.

Orca gives only the first 200 characters of the last message. A `BLOCKED` or
waiting text after them is not seen.

The list never prints message text, titles, or commands. Without Orca it says
`runner not found` and still checks the queue. It covers this machine only.

[AgentsView](https://github.com/wesm/agentsview) v0.52.0 has no "stale session"
marker. `agentsview session list` has `--active` (seen in the last 15 minutes) and
`--active-since`, but no flag for a session that stopped moving.

## Set it up

```bash
orca automations edit <automation-id> \
  --precheck 'node ~/.config/agentbrew/scripts/stuck-watch-precheck.mjs; test $? -ne 10'
```

The script exits 10 to skip. `test $? -ne 10` turns every other result into a
run. A missing `node`, a crash, or an Orca error therefore runs the model.

## When the model runs

| Signal | Rule |
|---|---|
| Load | The 5-minute load is above 40. |
| Session | An agent says `working` and had no update for 15 minutes, or 180 minutes with a working child. A missing or unknown state also starts a run. |
| Worker | An unfinished worker is not live, has no session that the script can match, or its own session reached the same time limit as above. |
| Dashboard | `dotfiles-mac-dashboard check` fails. A machine without it skips this signal. |

A session or worker that is `blocked` or `waiting` stays quiet on purpose: it
waits for a person, so a nudge cannot help.

A signal that did not change starts the model again only after 60 minutes. A
session that recovers and then stalls again is a new signal, so it runs at once.

## Check it

- `node ~/.config/agentbrew/scripts/stuck-watch-precheck.mjs --dry-run` prints the decision and its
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

Each scheduled precheck records its decision in `stuck-watch.jsonl` beside
`stuck-watch.json`. Each line holds Unix time in milliseconds, `run` or `skip`,
and counts for load, dashboard, agent and worker signals. Runs count new
signals. Skips count signals still in the repeat window. An error or timeout
sets `error` to true and starts the model. The log excludes identifiers and
titles. Each write removes entries aged 30 days or more. The list and dry
run leave the log alone.

From the state directory, count starts in the last 24 hours:

```bash
jq -s '[.[] | select(.time >= (now - 86400) * 1000 and .decision == "run")] | length' stuck-watch.jsonl
```

Aim for at most 12 starts per day. Check that a seeded silent chat gets a
nudge within 30 minutes. If it misses once, review the limits and disable
the precheck during investigation with
`orca automations edit "$WATCH_ID" --precheck ""`.
