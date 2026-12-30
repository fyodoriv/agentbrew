# Stuck-session watch precheck and stuck list

With a 15-minute silence limit, a watch that runs every 30 minutes finds
a silent agent within 45 minutes. Run it every 15 minutes to find the agent
within 30 minutes. These bounds assume each scheduled check runs on time.

[`scripts/stuck-watch-precheck.mjs`](../scripts/stuck-watch-precheck.mjs) asks a
cheap question first: is there anything to look at?

## List the stuck agents

```bash
node ~/.config/agentbrew/scripts/stuck-watch-precheck.mjs --list
```

`agentbrew sync` installs the standalone script there, so the command needs no
git clone. If you run agentbrew from a source checkout, rebuild with
`npm run build` before syncing a change to this helper.
It prints what is stuck now. It reads only, and writes nothing.

| Stuck | Rule |
|---|---|
| Quiet | An agent says `working` and had no new output for 15 minutes, or 180 minutes with a working child. The row says when a background task still runs. |
| Finished PR | The PR of the workspace is merged or closed, and the agent is `waiting` or `blocked`, or is not `working` and says that it waits for a PR, CI, checks, review or merge. |
| Blocked | The agent's last message names `BLOCKED <repo>#<number>`. |
| Queued | A check waited in the `heavy-run` queue for 60 minutes or more. |

The watch and list use the same limits. Both working thresholds accept
whole minutes from 5 to 720. The one-day search still covers a chat silent
for 13 hours. An unset limit uses the default silently. The CLI and watch
warn for each invalid saved limit and use its default. If the watch cannot
read or parse the settings file, it warns once and uses the defaults. The
warning omits saved values and file content. Running `config set`
with a missing or invalid limit value warns and saves the default.
Set the background limit with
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
  --precheck 'node ~/.config/agentbrew/scripts/stuck-watch-precheck.mjs --scheduled; test $? -ne 10'
```

The script exits 10 to skip. `test $? -ne 10` turns every other result into a
run. A missing `node`, a crash, or an Orca error therefore runs the model.

## Reuse one watch chat

Reuse one dedicated chat **only when the precheck skips most scheduled
runs**. Each model run reads the whole conversation again. A long chat
costs more tokens per run than a new one. See the [S29 token measurements](../revamp/worker-trial.md).

1. Set `WATCH_ID` to the automation ID and `BOT` to its bot name from
   `orca automations list` and `orca bot list`. Confirm the scheduled bot watch
   uses `--runs-in new`. A watch with its own agent, model or effort setting
   cannot use an existing chat. Skip it. Also skip thread destinations.

   Compare precheck skips with all scheduled runs on the latest page.
   Keep fresh chats unless `skipped` is more than half of `scheduled`.

```bash
orca automations runs --id "$WATCH_ID" --limit 100 --json |
  jq '[.result.runs[] | select(.trigger == "scheduled")]
    | {scheduled: length, skipped: map(select(.status == "skipped_precheck")) | length}'
```

2. Find the latest completed scheduled run. Check that its chat is still open
   on this bot and is separate from the bot's Home Chat.

```bash
CHAT_ID=$(orca automations runs --id "$WATCH_ID" --limit 100 --json |
  jq -er '[.result.runs[] | select(.trigger == "scheduled" and .status == "completed") | .chatSessionId | strings | select(length > 0)][0] // empty') &&
orca bot chats --bot "$BOT" --json |
  jq -e --arg id "$CHAT_ID" 'any(.result.chats[]; .id == $id and .closed == false and .home == false)'
```

3. Continue only if the check printed `true` and the chat belongs exclusively
   to the watch. Check its size before reuse and after each model run.
   This command uses the latest completed run to find the provider session.
   It prints the most recent positive context size in tokens from the last
   20 archived messages. Run it locally and keep the identifiers private.

```bash
SESSION=$(orca automations runs --id "$WATCH_ID" --limit 100 --json |
  jq -er --arg chat "${CHAT_ID:?}" '[.result.runs[] | select(.chatSessionId == $chat and .status == "completed")][0].usage.providerSessionId | strings | select(length > 0)') &&
agentsview session messages "$SESSION" --direction desc --limit 20 --json |
  jq -er '[.messages[] | select(.has_context_tokens and .context_tokens > 0)]
    | max_by(.ordinal) | .context_tokens // error("No recent context reading")'
```

   **Move to a new chat above 50,000 tokens.** If the reading is missing or
   stale, keep fresh chats until you can verify the size. To switch back,
   run `orca automations edit "$WATCH_ID" --runs-in new`. Wait for a scheduled
   model run to finish, then repeat the checks with the new chat.

4. For an eligible chat at or below 50,000 tokens, change only the run target.
   Leave the chat open or future runs will fail. The schedule, result
   destination and precheck stay in place.

```bash
orca automations edit "${WATCH_ID:?}" --runs-in "chat:${CHAT_ID:?}"
```

5. After two scheduled model runs, check that both completed in one chat.
   **Run now** bypasses the precheck. The command below excludes manual runs
   and scheduled skips.

```bash
orca automations runs --id "$WATCH_ID" --limit 100 --json |
  jq --arg target "${CHAT_ID:?}" '[.result.runs[] | select(.trigger == "scheduled" and (.status | startswith("skipped_") | not))][:2]
      | {runs: length, completed: map(select(.status == "completed")) | length,
         chats: map(.chatSessionId) | unique | length,
         onTarget: all(.[]; .chatSessionId == $target)}'
```

Expect `runs` and `completed` to be 2, `chats` to be 1 and `onTarget` to be true.
If a run fails or opens another chat, restore the previous mode with
`orca automations edit "$WATCH_ID" --runs-in new`.

For a **provider** automation in an existing workspace, Orca offers
`--reuse-session` while its previous session stays live. Use
`--fresh-session` to undo it. Extra agent arguments prevent session reuse.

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
titles. Each writer appends one line in a single write. Only the scheduled
precheck trims the file. Add `--scheduled` to the saved precheck command
as shown above. Use this option on one schedule only.

Above 512 KiB the scheduled run copies the last 30 days to a temporary file.
It copies new appends before replacement and reads the original file again
after replacement to pick up writes during the rename. Older entries can
remain until the next trim.
The list and dry run leave the log alone.

From the state directory, count starts in the last 24 hours:

```bash
jq -s '[.[] | select(.time >= (now - 86400) * 1000 and .decision == "run")] | length' stuck-watch.jsonl
```

Aim for at most 12 starts per day. Check that a seeded silent chat gets a
nudge within 30 minutes. If it misses once, review the limits and disable
the precheck during investigation with
`orca automations edit "$WATCH_ID" --precheck ""`.
