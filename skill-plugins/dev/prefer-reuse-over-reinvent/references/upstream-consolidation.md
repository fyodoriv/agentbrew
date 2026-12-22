# Research how to retire or shrink a repository

Use this workflow when the owner wants to lower maintenance by moving to an
active open-source project. Aim to adopt one best-fit upstream, retire the
local implementation, and contribute to the project that takes over. A thin
mediator is a fallback for a required gap. Agree on the maintenance outcome
and preserve the workflows people actually use.

## Establish the replacement contract

- Read the current revision, user docs, behavior tests, release surfaces, and
  active work. Use telemetry, issue history, and release history when available.
  Record the evidence behind the workload and mark owner-time estimates.
- Write a short list of user journeys. For each one, record the input, expected
  outcome, and failure behavior. Mark which gaps rule out a migration.
  Include storage ownership, compatibility, data export, and any consistency
  guarantees that affect users. Ask whether consumers can adopt the upstream
  file format and commands. Require compatibility where callers depend on it.
- Record what can be retired, what can move upstream, and what might be unique.
  Set a measurable adoption gate and an abort threshold before running a pilot.

## Find candidates before you shortlist

Frame the hunt by the outcome, as if you were setting up from scratch. Ask
"what do the best setups use for X today?", not "what replaces my tool?". A
replacement-shaped search finds sync engines and misses the curated content,
presets and templates people actually adopt. Search for content as well as
engines. Seed the shortlist with the model's own candidates, then count how
many finalists the searches found beyond those seeds. Zero means the search
only confirmed what you already knew.

Use existing search tools, not a custom crawler. For the general workflow,
install the `search-first` skill (`agentbrew install search-first`). A
14-need benchmark (2026-12-04: qualified GitHub search 14/14 hits, model
recall 13/14, web search 11/14) ranked these channels:

1. GitHub repository search with qualifiers found every answer in its top 10:
   `gh search repos "<3-5 words> in:name,description,readme stars:>50"`, or the
   GitHub MCP `search_repositories` tool. Run two or three short keyword variants.
   A long phrase or a plain keyword search often returns nothing.
2. Ask the model for candidates first. Its memory found all but one answer, but
   it missed a new feature inside a known tool, and it cannot give current stats.
3. Web search adds names, but its top results are mostly forks. Resolve each
   name to the upstream repo.
4. To find a feature inside a known tool, read which engine new high-star
   setups run on. Confirm adoption with GitHub code search for its config keys.

Run one search call per command. GitHub search allows 30 calls a minute, and
agent hooks block `sleep` loops, so do not script pauses.
Record each exact query and its yield. When a site refuses scripts, mark that
channel unswept and say that nothing depends on it. Never fill it from memory.
Label a finalist row **verified** only when every part it names ran against a
pinned release. A row with any dry-run part is **partly verified**.

## Shortlist one to five candidates

Search by workflow and failure mode, plus the project's dependency registry and
prior art. Rank by fit, then project health and popularity. Record dated stars
or installs, release cadence, maintainer activity, license, distribution,
supported versions, and the stable API or CLI. A popular client may still need
a hosted or proprietary service. Say who operates that service.

Use upstream source, versioned docs, release metadata, and current issue and PR
state. In a matrix, label each important behavior **verified**, **documented**,
**requires adaptation**, **missing**, or **unknown**. A passing command against
a released version supports verified. A claim on the default branch does not
prove the feature exists in the installed release.

Run a pinned, isolated fixture against the top candidates. Include the smallest
negative case that could reverse the recommendation, such as a failed dependency
lookup, interrupted write, or two workers racing. Keep customer data and live
credentials out of the fixture. If the owner requests Orca or a model, use the
available runner's documented launch and model options. Record a successful
receipt and actual output. Use independent review when available and authorized.
Before a fault injection, assert its precondition and print it, for example
that the task is running before you kill its daemon. A paused queue once made
a crash test pass for the wrong reason.

## Decide what to adopt

Choose one primary upstream when its released behavior satisfies the required
workflows and the data can move safely. Prefer its native workflow and ownership
model. Bring over a small missing capability only when it serves upstream users
and maintainers welcome it. A practical consolidation can mean user migration,
an upstream patch, and retirement of the old repo. Confirm maintainer approval
before promising a code transfer or project merger.

Compare direct adoption, one thin mediator design, and maintaining the current
repo. Recommend the mediator only if a required gap survives the upstream fit
and migration checks. Name the gap, who owns the remaining work, and when the
wrapper can be deleted or reconsidered. Keep the current source in use when
no upstream meets a correctness gate. Name which findings could change that.

Make each required behavior traceable to one upstream or one explicit remaining
responsibility. Name the owner of each store, data translation, process, and
test. A thin mediator owns only essential compatibility or policy and delegates
storage, sync, locking, and scheduling where upstream provides them.

Measure maintenance by churn as well as size. Count the commits and fix
commits that touched each retirable file set over a fixed window, and report
both shares. Small files that churn often can carry twice their line share of
the work. Set the success and pivot thresholds on the measured share, and
report a miss plainly with the narrower wins.

Estimate one-time migration work and recurring owner work for each option.
Count release fixes, dependency PRs, compatibility changes, on-call recovery,
docs, and support. Use a range, name the assumed event frequency, and show what
would overturn the recommendation. Never use a high aggregate score to waive
a missing correctness guarantee.

Give a reversible rollout. Export and reconcile identifiers and active state
before a one-writer cutover. Exercise rollback with a fixture, including how to
capture changes accepted after cutover. Keep the current source authoritative
until the gate passes. Define a time-limited rollback window and the evidence
needed to stop old releases, remove production write paths, and archive the
repo while preserving links and migration instructions.

## Make updates a scheduled workflow

Name the exact package, binary, image, or Git pin the updater will manage. Use
the repo's existing updater when it can monitor that type. Otherwise choose a
maintained updater with a supported package manager or data source. Pin released
versions and lock or verify the artifacts. For direct adoption, put the scheduled
gate where consumers still own a pin. Track the upstream release process and
retire the old repo's release automation when consumers have switched.

Specify cadence, time zone, who runs the updater, the version policy, and what
happens when a release fails. Separate update discovery from promotion. Test
the proposed pin with a fresh install, the retained user journeys, and the
negative cases that protect the boundary. Keep the known-good version when
checks fail. Allow automatic merge only for the agreed update class with passing
required checks. Define review for breaking updates and rollback if a merged
update regresses.

Validate the updater config and exercise an old-to-new change plus a rejection.
Use a dry run in an isolated checkout when available. Distinguish a local dry
run from proof that the hosted schedule has run. Deploy or merge only with the
authorization that applies to the target repo.

## Become a contributor to the chosen upstream

Check contribution rules, maintainer direction, and overlapping open or merged
issues and PRs. Find the smallest upstream change that removes a reason to keep
local code. Prefer a reproducible failing case, a narrow patch, and a docs or test
fixture. Name where it belongs, its acceptance case, and why maintainers and
users benefit. Recommend supporting an active PR when it already owns the gap.
Plan a repeatable contribution path with the chosen project. Start with a
maintainer-agreed issue and a local regression case. Follow the review and the
first release that contains it. Then take on a related test, docs improvement,
or small design task in the same area. Explain what the user can learn and what
public work they can point to. Keep maintainer acceptance and career results
conditional. Keep posting or opening a PR subject to the applicable authorization.

## Deliver

Start with the recommendation and your confidence. Include the candidate matrix,
test evidence, estimated owner work, rollout and rollback, scheduled update
config or recipe, and one concrete contribution. Keep an artifact updated with
the plan and findings when requested. Separate tested facts, estimates, and
choices that depend on an upstream maintainer or a live deployment.
