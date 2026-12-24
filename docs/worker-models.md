# Worker models

One setting names the model that plans and the model that writes code. The
`quota-sprint` skill and the `run-goal` Orca recipes read it at every worker
start.

```bash
agentbrew config set plannerModel claude-opus-5-6
agentbrew config set implementerModel claude-sonnet-5-6
```

| Key | Default | Value |
|---|---|---|
| `plannerModel` | `claude-opus-5-6` | a model id |
| `plannerEffort` | `xhigh` | `low`, `medium`, `high`, `xhigh`, `max` |
| `implementerModel` | `claude-sonnet-5-6` | a model id |
| `implementerEffort` | `medium` | `low`, `medium`, `high`, `xhigh`, `max` |
| `implementerAgents` | `claude,kimi,codex` | ordered agent ids, no spaces |

- Planners plan, review and merge. Implementers write code.
- The model and effort apply to Claude. Kimi and Codex keep the model from their own config.
- `agentbrew config` shows each value and its source.

## Review records

Each [`PR-REVIEW v1` record](../revamp/STORIES.md#the-s05-review-rule) names the model that reviewed.

- `record` accepts a Claude, GPT or Kimi model id, such as `claude-opus-5-6`.
  It refuses a role or agent name, such as `Coordinator` or `claude-code`.
- Without `--reviewer`, `record` writes `plannerModel`.
- Pass `--reviewer` when another model reviewed, such as a Codex or Kimi worker.
