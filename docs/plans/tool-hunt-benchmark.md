# Tool-hunt benchmark: which existing search tools find an open-source tool

Date: 2026-12-04. Question: what is the best existing way for an agent to find
an open-source tool for a need? Answer: no custom tool is needed. Use the
third-party `search-first` skill (`agentbrew install search-first`) with
qualified GitHub repository search, the model's own candidates, and web search.
The order is in the
[consolidation workflow](../../skill-plugins/dev/prefer-reuse-over-reinvent/references/upstream-consolidation.md#find-candidates-before-you-shortlist).

## Method

Each need has accepted answers that were fixed before any search ran. Each
keyword channel got the same three short queries per need, also fixed before
any search ran. A hit means an accepted answer in a channel's top 10 for any of
the three queries. The web channels got the plain need as
`open source tool to <need>`.

| Need id | Need | Keyword queries | Accepted answers |
|---|---|---|---|
| mac-bootstrap | declaratively set up a Mac: defaults, dotfiles and packages, and heal drift | mac setup dotfiles defaults; macos bootstrap declarative; dotfiles manager macos defaults | jdx/mise |
| cmd-queue | queue long-running shell commands and run them in the background with a daemon | command queue daemon; task queue shell commands; queue shell commands background | nukesor/pueue |
| upgrade-all | upgrade every package manager and tool on my machine with one command | upgrade everything one command; update all package managers; system upgrade all tools | topgrade-rs/topgrade |
| ts-unused | find unused files, dependencies and exports in a TypeScript project | unused dependencies exports typescript; find unused files typescript; dead code typescript | webpro-nl/knip |
| cli-bench | benchmark command-line programs with statistics | command line benchmarking tool; benchmark shell commands; cli benchmark statistics | sharkdp/hyperfine |
| term-gif | record a terminal session to a GIF from a script | terminal gif recorder script; record terminal gif; terminal recording scripted | charmbracelet/vhs, asciinema/asciinema, faressoft/terminalizer |
| actions-local | run GitHub Actions workflows locally | run github actions locally; github actions local runner; test github workflows locally | nektos/act |
| secret-scan | scan git history for leaked secrets | scan git history secrets; secret scanner git; detect leaked credentials repository | gitleaks/gitleaks, trufflesecurity/trufflehog |
| openapi-mock | mock HTTP server generated from an OpenAPI spec | openapi mock server; mock server from openapi spec; api mocking openapi | stoplightio/prism |
| runtime-versions | manage versions of Node, Python and Ruby with one tool | version manager node python ruby; multiple runtime version manager; polyglot version manager | jdx/mise, asdf-vm/asdf |
| git-tui | terminal UI for git | git terminal ui; git tui; terminal git client | jesseduffield/lazygit, gitui-org/gitui, jonas/tig |
| diff-pager | syntax-highlighting pager for git diffs | git diff pager syntax highlighting; diff viewer terminal syntax; git pager | dandavison/delta |
| shell-format | auto-format shell scripts | shell script formatter; format bash scripts; shell formatter | mvdan/sh |
| link-check | check Markdown and docs for broken links | broken link checker markdown; link checker docs; check dead links | lycheeverse/lychee, tcort/markdown-link-check |

## Results (hits out of 14)

| Channel | How it ran | Hits | Notes |
|---|---|---|---|
| GitHub search, qualified | `gh api search/repositories -f q="<query> in:name,description,readme stars:>50"` | **14** | Also the GitHub MCP `search_repositories` tool |
| Model recall | Haiku with no tools, 10 repos per need | 13 | Missed mac-bootstrap, a new feature inside a known tool |
| SearXNG, web engines | local `searxng/searxng` image, plain need | 13 | Lenient match: a name in any result URL counted; needs Docker running |
| Web search | the agent's web search tool, plain need | 11 | Two hits were forks or names only; top results are mostly forks |
| GitHub search, sorted by stars | `<query> stars:>100`, sort by stars | 10 | |
| GitHub topics | one topic per need, sorted by stars | 9 | Needs the right topic name |
| Hacker News (Algolia API) | stories, GitHub links in the story URL | 8 | Favors older, well-known tools |
| SearXNG, code engines | `!gh !hn !npm !crates !pypi <query>`, no login | 6 | Its GitHub engine has no qualifiers and a low anonymous rate limit |
| crates.io search | | 5 | Only for Rust tools |
| npm search | | 4 | Only for JavaScript tools |

Probed but not scored: ecosyste.ms has no free-text repository search. OSS
Insight shut its API down on 2026-12-04. AlternativeTo answers scripts with a
bot challenge. libraries.io needs an API key. grep.app returned HTTP 429.
LibHunt pages are scriptable but mix in sidebar links, so they are noisy.

## Third-party tools considered

| Tool | Stars (2026-12-04) | License | Verdict |
|---|---|---|---|
| [affaan-m/ECC](https://github.com/affaan-m/ECC) `search-first` skill | 316,344 (repo) | MIT | Adopted: catalog entry `search-first` |
| [github/github-mcp-server](https://github.com/github/github-mcp-server) | 34,970 | MIT | Already in the catalog as `github`; its `search_repositories` is the top channel |
| [searxng/searxng](https://github.com/searxng/searxng) + [mcp-searxng](https://github.com/ihor-sokoliuk/mcp-searxng) | 40,178 + 1,403 | AGPL-3.0 + MIT | Not adopted: needs a running container and scored below the built-in web search plus GitHub search |
| [LearningCircuit/local-deep-research](https://github.com/LearningCircuit/local-deep-research) | 9,730 | MIT | Not adopted: a general research agent; no gain over the channels above for this job |
| [assafelovic/gpt-researcher](https://github.com/assafelovic/gpt-researcher) | 31,062 | Apache-2.0 | Not adopted: same reason |

## Limits

- 14 needs, chosen by one author. The queries were fixed in advance, but a new
  set may rank the channels differently. Rerun before you change the order.
- One run per channel, on one day. Search results change over time.
- Hits count the top 10 only; rank inside the top 10 was not scored.
