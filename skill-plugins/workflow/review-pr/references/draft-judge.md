# Draft judge

Before showing any draft to be posted as the user (PR review, chat message, DM,
thread reply, issue or PR comment), send it to a fresh subagent judge, which
has not seen the reasoning.

## Judge input

- The whole draft, word for word.
- The source facts it relies on: for a review, the PR state, checks, and the
  diff hunks each comment points at; for a message, the thread or ticket data
  and the member list of the target conversation.
- For a reply, the link to the message being answered, never a description.
- The checks below.

## Checks

1. Every person the draft asks is a member of the target conversation. A
   non-member is named in plain text with "I'll ping them directly", and the
   ask goes to them in its own message. A member the message must notify gets a real mention
   in the chat tool's format, id from the member list: plain text notifies no one.
2. Every ticket, PR, and issue id is a link with the id as its label, for
   example `[ABC-123](https://tracker.example.com/browse/ABC-123)`.
3. Every fact matches the source data. Nothing is assumed: "X is the assignee
   and the ticket is closed" does not mean "X closed it".
4. It says who it is for and what each person must do, or that no action is
   needed.
5. Reviews only: each finding sits under its severity heading, and a finding
   with no `Failure scenario:` line is not worded as a proven bug.
6. A review ask has a functional judge PASS for every stated feature at the
   current head. Reject a missing verdict or proof, or any FAIL. If the
   human-review or audience-order rule is enabled, the user confirmed the
   check or proof page first.
7. If the draft describes or proposes a new test suite, manifest, script, or CI step,
   reject it when an existing one can do the job. Name its path.
8. When the optional chat-merge-recent-message rule applies, reject an edit if
   a reader already acted on the original, or for a nudge or follow-up on a later calendar day
   in the user's timezone. Check both in the source.
9. For a reply, open every attachment on that message yourself.
   Reject if any attachment stayed unopened, or the draft is about something
   other than what it shows.
10. When the optional `review-ask-post` rule applies to a review ask, demo or
    launch, check live, not from an older post. Reject a reply in an old thread,
    media that a read-back does not show, a listed blocker that was not
    rechecked, an ask whose merge would ship a broken or unflagged feature, or a
    re-review that does not mention the earlier commenter first.
11. When the optional `ask-for-volunteers` rule applies, reject a draft that
    assigns or proposes an owner for another person, unless the source shows
    that the tracker assigns them or they agreed.
12. When the optional `task-fields` rule applies to a new task or issue draft,
    reject it if a field is missing or empty: Why, What, Theory, Done when,
    Signal, Start here, Pivot, Ambition. A Pivot with no trigger or no action
    beyond a retry also fails.

## Judge answer

The first line is `APPROVED` or `REJECTED`. Any other first line counts as
`REJECTED`. After `REJECTED`, one line per failed check: the check number, the
quoted text, and the fix. Show or post the draft only after `APPROVED`.

- Fix and judge again. After 2 `REJECTED` rounds, stop. Tell the user which checks still failed
  and hold the draft.
- Any change to an approved draft (the user's edit, a new run after the head
  moved) needs a new judge round before it is posted.
