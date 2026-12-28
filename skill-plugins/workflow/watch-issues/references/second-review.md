# Review by a second vendor before a merge

Every PR that the loop merges gets one review first. A second vendor sees
defects that the writer's vendor misses.

## Pick the reviewer

The writer is the agent that wrote the change. Check the other vendor:
`codex login status` for Codex, `claude auth status` for Claude. Exit 0 means
signed in. Run the check and the review in the PR worktree, outside the agent
sandbox.

Get the default branch. It is not always `main`:

```sh
base="$(git symbolic-ref --short refs/remotes/origin/HEAD)"
```

| Writer | Reviewer, when signed in |
|---|---|
| Claude or another agent | `codex review --base "$base" -c model="gpt-6.2-sol" -c model_reasoning_effort="high"` |
| Codex | `git diff "$base"...HEAD \| claude -p "Review this diff. List the blocking defects first."` |

**No second vendor signed in:** a fresh chat of the writer's vendor reviews the
same diff (an Orca review worker on the Orca route, else a subagent). Give it
the diff and not your conclusion. The writer never reviews its own change. Put
this line in the pass report: `same-vendor review: no second vendor signed in`.

## Act on the result

- **Blocking finding:** fix it, or answer it with a test. Then review again.
- **The review command exits non-zero:** do not merge. Label the PR, and do not
  run `--done` for its item:

  ```sh
  gh label create cross-review-pending --force
  gh pr edit <number> --add-label cross-review-pending
  ```

- At the start of each pass, run
  `gh pr list --author @me --label cross-review-pending` in each repo and
  review those PRs again. Remove the label when the review passes.
