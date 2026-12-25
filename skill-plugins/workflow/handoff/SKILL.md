---
name: handoff
description: >
  Compact the current conversation into a handoff document so a fresh agent
  session can continue without losing context. Use when a long session is
  ending, a context limit is close, or a coordinator chat is due for its handoff.
argument-hint: "[what the next session will focus on]"
---

# Handoff

Write a handoff document summarising the current conversation so a fresh agent can continue the work.

Save it to a path produced by `mktemp -t handoff-XXXXXX.md` (read the file first with the Read tool before writing).

**Do not duplicate** content already in other artifacts — reference them by path instead:
- Committed code: reference file path + commit SHA
- Open PRs / issues: reference URL or number
- TASKS.md entries: reference task ID
- ADRs / specs: reference path

Include:
1. **What was accomplished** this session (1–3 bullets, reference artifacts by path/SHA)
2. **Current state** — what's working, what's broken, what's in-flight
3. **Next steps** — ordered, specific, actionable
4. **Gotchas** — non-obvious things that tripped up this session that a fresh agent would hit again
5. **Suggested skills** for the next session, if any

If the user passed an argument, treat it as a description of what the next session will focus on and tailor the "Next steps" section accordingly.

## Coordinator chats

A coordinator (a chat that runs workers) hands off after **3 compactions**, but
**never before it is 12 hours old**, unless the owner asks. It hands off earlier
when it cannot continue, or cannot rebuild its state from the goal contract and
its state file. It does not wait for a full context. Read both numbers with the command in `run-goal` `references/orca-workers.md`
(Coordinator handoff), and follow the launch steps there.

Keep the handoff under 8,000 characters. The fresh chat reads all of it. Put
older detail in a second file that the fresh chat searches, not reads.

Its handoff also lists:

- the goal contract path, the plan artifact, and the Orca Run id;
- each open worker: dispatch id or terminal handle, worktree path, state, and
  unsaved work;
- the watchers and schedules to start again;
- each approval, quoted with its scope. A one-time approval does not carry
  over to the new chat.

Save it next to the goal contract when one exists, so it outlives the temp
folder.
