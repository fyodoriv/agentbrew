# Stuck-session watch precheck and stuck list

An Orca automation can watch for stuck agent sessions every 30 minutes. A model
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
| Quiet | An agent says `working` and had no new output for 30 minutes. The row says when a background task still runs. |
| Finished PR | The PR of the workspace is merged or closed, and the agent is `waiting` or `blocked`, or is not `working` and says that it waits for a PR, CI, checks, review or merge. |
| Blocked | The agent's last message names `BLOCKED <repo>#<number>`. |
| Queued | A check waited in the `heavy-run` queue for 60 minutes or more. |

Change a threshold with `agentbrew config set stuckWorkingMinutes <minutes>` or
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

## Reuse one watch chat

For a scheduled **bot** watch that starts a new chat each time, route future
runs to an open chat dedicated to this watch. The bot keeps the conversation
history. Leave this chat open or later runs will fail. No chat gets closed.

1. Set `WATCH_ID` to the automation ID and `BOT` to its bot name from
   `orca automations list` and `orca bot list`. Confirm the watch uses
   `--runs-in new`. Skip watches with a thread destination or a custom
   agent, model or effort. These settings require new chats.
2. Find the latest completed scheduled run. Check that its chat is still open
   on this bot and is separate from the bot's Home Chat.

```bash
CHAT_ID=$(orca automations runs --id "$WATCH_ID" --limit 100 --json |
  jq -er '[.result.runs[] | select(.trigger == "scheduled" and .status == "completed") | .chatSessionId | strings | select(length > 0)][0] // empty') &&
orca bot chats --bot "$BOT" --json |
  jq -e --arg id "$CHAT_ID" 'any(.result.chats[]; .id == $id and .closed == false and .home == false)'
```

3. Continue only if the check printed `true`. Verify locally that the chat
   still belongs exclusively to the watch. Skip this change if other work
   shares it. Keep the existing schedule, result destination and precheck.

```bash
orca automations edit "${WATCH_ID:?}" --runs-in "chat:${CHAT_ID:?}"
```

4. After two scheduled model runs, check that both completed in one chat.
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
If a run fails or
opens another chat, restore the previous mode with
`orca automations edit "$WATCH_ID" --runs-in new`.

For a **provider** automation in an existing workspace, Orca offers
`--reuse-session` while its previous session stays live. Use
`--fresh-session` to undo it. Extra agent arguments prevent session reuse.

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

The goal is that 70% or more of the last 100 runs are skipped, with a stuck
session still nudged. If the
precheck misses a stuck session twice, remove it
(`orca automations edit <automation-id> --precheck ""`) and set the watch to run
each hour.
