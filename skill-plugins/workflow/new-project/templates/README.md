# {{NAME}}

{{DESCRIPTION}}

It is for: FILL: who uses it and the one job it does for them.

## Quickstart

```bash
git clone FILL: repo URL && cd {{NAME}} && scripts/setup.sh
```

`scripts/setup.sh` installs everything and ends with `scripts/doctor.sh`. Then start it with `/{{NAME}}` in your agent: it opens the web UI. It runs with sane defaults; the UI's settings show them, and your agent changes one with `{{NAME}} config set <key> <value>`. Every action runs in the web UI and through an agent, from one action registry (`{{NAME}} actions --json` lists them for agents). FILL: add the parity test (a test file whose name contains `parity`) that fails when an action misses the UI or agent path. Then
`scripts/check.sh` runs the full gate.

## Docs

The docs map is [docs/README.md](docs/README.md). Agents start at [AGENTS.md](AGENTS.md).
