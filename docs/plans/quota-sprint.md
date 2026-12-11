# Quota sprint prediction

Hypothesis: a capped, deadline-aware coordinator can checkpoint one chat per eligible issue and resume unfinished work once.

Measurement: run `bash skill-plugins/workflow/quota-sprint/tests/sprint.sh` with fixture logs and stub Orca and GitHub commands. Count launches, urgent replies, and continuations.

Success: one initial launch per selected issue within the cap, one answer per distinct question, and zero duplicate or unconfirmed continuations. Pivot on any mismatch. Measure weekly percentage points per minute in actual use before raising the cap.

Anchor: [worker startup context measurements](https://github.com/fyodoriv/agentbrew/issues/1745).
