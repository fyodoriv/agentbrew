# Wait for a current PR head

Hypothesis: a bounded watcher can follow repeated base updates and return the
checked head without asking the operator to restart the watcher.

Measurement: run `python3 -m unittest discover -s scripts -p test_pr_readiness.py`.
Use scripted GitHub responses to change the base and head between reads.

Success: all scenarios pass and zero stale heads return READY. Pivot: one false
READY or one wait beyond the deadline requires revising the polling protocol.

Anchor: [issue 1758](https://github.com/fyodoriv/agentbrew/issues/1758) reports
repeated base updates while checks ran.
